import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { db } from '../database.js';
import { config } from '../config.js';

const execFileAsync = promisify(execFile);

class SessionStore {
  constructor() {
    this.bucketReady = false;
    this.inFlightBackups = new Set();
    this.lastBackupAt = new Map();
    this.pendingTimers = new Map();
  }

  isEnabled() {
    return Boolean(config.sessionBackup?.enabled && db.isConfigured() && db.getSupabase());
  }

  getObjectKey(accountIndex) {
    return `baileys-account-${parseInt(accountIndex, 10)}.tar.gz`;
  }

  async ensureBucket() {
    if (!this.isEnabled()) return false;
    if (this.bucketReady) return true;

    const supabase = db.getSupabase();
    const bucketName = config.sessionBackup.bucket || 'cvisual-wa-sessions';

    try {
      const { data: buckets, error: listErr } = await supabase.storage.listBuckets();
      if (listErr) {
        console.warn('[SessionStore] listBuckets error:', listErr.message);
        return false;
      }

      const exists = Array.isArray(buckets) && buckets.some(b => b.name === bucketName || b.id === bucketName);
      if (!exists) {
        let { error: createErr } = await supabase.storage.createBucket(bucketName, {
          public: false,
          fileSizeLimit: 45 * 1024 * 1024
        });
        if (createErr && !String(createErr.message || '').toLowerCase().includes('already exists')) {
          ({ error: createErr } = await supabase.storage.createBucket(bucketName, { public: false }));
        }
        if (createErr && !String(createErr.message || '').toLowerCase().includes('already exists')) {
          console.warn('[SessionStore] createBucket error:', createErr.message);
          return false;
        }
        console.log(`[SessionStore] Created private bucket "${bucketName}" for session persistence.`);
      }

      this.bucketReady = true;
      return true;
    } catch (err) {
      console.warn('[SessionStore] ensureBucket exception:', err.message);
      return false;
    }
  }

  hasLocalSession(sessionDir) {
    try {
      if (!sessionDir || !fs.existsSync(sessionDir)) return false;
      const credsFile = path.join(sessionDir, 'creds.json');
      if (!fs.existsSync(credsFile)) return false;
      const raw = fs.readFileSync(credsFile, 'utf8');
      const parsed = JSON.parse(raw);
      return Boolean(parsed && parsed.registered === true && (parsed.me?.id || parsed.signedIdentityKey));
    } catch {
      return false;
    }
  }

  async listBackedUpIndices() {
    if (!this.isEnabled()) return new Set();
    try {
      const bucketOk = await this.ensureBucket();
      if (!bucketOk) return new Set();
      const supabase = db.getSupabase();
      const bucketName = config.sessionBackup.bucket || 'cvisual-wa-sessions';
      const { data, error } = await supabase.storage.from(bucketName).list('', { limit: 100 });
      if (error || !Array.isArray(data)) return new Set();

      const indices = new Set();
      for (const item of data) {
        const m = /^baileys-account-(\d+)\.tar\.gz$/.exec(String(item.name || ''));
        if (m) indices.add(parseInt(m[1], 10));
      }
      return indices;
    } catch {
      return new Set();
    }
  }

  /**
   * Packs a local Baileys session directory into a gzipped buffer in-memory.
   * Completely independent of OS-level tar binaries.
   */
  packSessionDir(sessionDir) {
    if (!fs.existsSync(sessionDir)) return null;
    const files = fs.readdirSync(sessionDir);
    const bundle = {};
    for (const f of files) {
      if (f.endsWith('.tmp')) continue;
      const fullPath = path.join(sessionDir, f);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile()) {
          bundle[f] = fs.readFileSync(fullPath, 'base64');
        }
      } catch {}
    }
    if (!bundle['creds.json']) return null;
    return zlib.gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'));
  }

  /**
   * Unpacks a session buffer into a target directory.
   * Supports both pure in-memory zlib bundles and legacy tar.gz archives.
   */
  async unpackSessionBuffer(buffer, sessionDir) {
    fs.mkdirSync(sessionDir, { recursive: true });

    // 1. Try pure in-memory JSON bundle (fast & robust)
    try {
      const unzipped = zlib.gunzipSync(buffer);
      const bundle = JSON.parse(unzipped.toString('utf8'));
      if (typeof bundle === 'object' && bundle !== null && bundle['creds.json']) {
        for (const [filename, b64] of Object.entries(bundle)) {
          fs.writeFileSync(path.join(sessionDir, filename), Buffer.from(b64, 'base64'));
        }
        return true;
      }
    } catch {}

    // 2. Fallback to tar extract for any older archives
    const tmpTar = path.join(os.tmpdir(), `wa-restore-legacy-${Date.now()}.tar.gz`);
    try {
      const parentDir = path.dirname(sessionDir);
      fs.writeFileSync(tmpTar, buffer);
      await execFileAsync('tar', ['-xzf', tmpTar, '-C', parentDir], { timeout: 20000 });
      return this.hasLocalSession(sessionDir);
    } catch {
      return false;
    } finally {
      try {
        if (fs.existsSync(tmpTar)) fs.unlinkSync(tmpTar);
      } catch {}
    }
  }

  async restore(accountIndex, sessionDir) {
    if (!this.isEnabled()) return false;
    const idx = parseInt(accountIndex, 10);

    if (this.hasLocalSession(sessionDir)) {
      return true;
    }

    const bucketOk = await this.ensureBucket();
    if (!bucketOk) return false;

    const supabase = db.getSupabase();
    const bucketName = config.sessionBackup.bucket || 'cvisual-wa-sessions';
    const key = this.getObjectKey(idx);

    try {
      const { data, error } = await supabase.storage.from(bucketName).download(key);
      if (error || !data) {
        console.log(`[SessionStore] No stored Baileys session yet for Line ${idx} — fresh QR ready.`);
        return false;
      }

      const arrayBuf = await data.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      if (buffer.length < 50) {
        return false;
      }

      const ok = await this.unpackSessionBuffer(buffer, sessionDir);
      if (!ok || !this.hasLocalSession(sessionDir)) {
        try {
          if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });
        } catch {}
        return false;
      }

      console.log(`[SessionStore] ✅ Restored WhatsApp session for Line ${idx} (${(buffer.length / 1024).toFixed(1)} KB).`);
      return true;
    } catch (err) {
      console.warn(`[SessionStore] Restore failed for Line ${idx}:`, err.message);
      return false;
    }
  }

  scheduleBackup(accountIndex, sessionDir, delayMs = 3000) {
    if (!this.isEnabled()) return;
    const idx = parseInt(accountIndex, 10);

    if (this.pendingTimers.has(idx)) {
      clearTimeout(this.pendingTimers.get(idx));
    }
    const timer = setTimeout(() => {
      this.pendingTimers.delete(idx);
      this.backup(idx, sessionDir).catch(() => {});
    }, delayMs);
    this.pendingTimers.set(idx, timer);
  }

  async backup(accountIndex, sessionDir) {
    if (!this.isEnabled()) return false;
    const idx = parseInt(accountIndex, 10);
    if (this.inFlightBackups.has(idx)) return false;
    if (!this.hasLocalSession(sessionDir)) return false;

    const bucketOk = await this.ensureBucket();
    if (!bucketOk) return false;

    this.inFlightBackups.add(idx);
    const supabase = db.getSupabase();
    const bucketName = config.sessionBackup.bucket || 'cvisual-wa-sessions';
    const key = this.getObjectKey(idx);

    try {
      const buffer = this.packSessionDir(sessionDir);
      if (!buffer || buffer.length < 50) {
        return false;
      }

      const { error } = await supabase.storage.from(bucketName).upload(key, buffer, {
        upsert: true,
        contentType: 'application/gzip'
      });

      if (error) {
        console.warn(`[SessionStore] Upload backup failed for Line ${idx}:`, error.message);
        return false;
      }

      this.lastBackupAt.set(idx, Date.now());
      console.log(`[SessionStore] 💾 Backed up WhatsApp session for Line ${idx} (${(buffer.length / 1024).toFixed(1)} KB).`);
      return true;
    } catch (err) {
      console.warn(`[SessionStore] Backup failed for Line ${idx}:`, err.message);
      return false;
    } finally {
      this.inFlightBackups.delete(idx);
    }
  }

  async remove(accountIndex) {
    const idx = parseInt(accountIndex, 10);
    if (this.pendingTimers.has(idx)) {
      clearTimeout(this.pendingTimers.get(idx));
      this.pendingTimers.delete(idx);
    }
    this.lastBackupAt.delete(idx);

    if (!this.isEnabled()) return false;
    const bucketOk = await this.ensureBucket();
    if (!bucketOk) return false;

    try {
      const supabase = db.getSupabase();
      const bucketName = config.sessionBackup.bucket || 'cvisual-wa-sessions';
      const { error } = await supabase.storage.from(bucketName).remove([this.getObjectKey(idx)]);
      if (error) {
        console.warn(`[SessionStore] Remove backup error for Line ${idx}:`, error.message);
        return false;
      }
      console.log(`[SessionStore] Deleted cloud session backup for Line ${idx}.`);
      return true;
    } catch (err) {
      console.warn(`[SessionStore] Remove backup exception for Line ${idx}:`, err.message);
      return false;
    }
  }
}

export const sessionStore = new SessionStore();
