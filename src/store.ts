import { ResponseStateStore, StoredResponseRecord } from "./types";
import {
  DEFAULT_STATE_MAX_BYTES,
  DEFAULT_STATE_MAX_RECORD_BYTES,
  DEFAULT_STATE_MAX_RECORDS,
} from "./config";

export interface MemoryResponseStateStoreOptions {
  maxRecords?: number;
  maxBytes?: number;
  maxRecordBytes?: number;
}

export class MemoryResponseStateStore implements ResponseStateStore {
  private readonly records = new Map<string, StoredResponseRecord>();
  private readonly sizes = new Map<string, number>();
  private readonly maxRecords: number;
  private readonly maxBytes: number;
  private readonly maxRecordBytes: number;
  private totalBytes = 0;

  constructor(options: MemoryResponseStateStoreOptions = {}) {
    this.maxRecords = options.maxRecords ?? DEFAULT_STATE_MAX_RECORDS;
    this.maxBytes = options.maxBytes ?? DEFAULT_STATE_MAX_BYTES;
    this.maxRecordBytes = options.maxRecordBytes ?? DEFAULT_STATE_MAX_RECORD_BYTES;
  }

  get(id: string): StoredResponseRecord | undefined {
    const record = this.records.get(id);
    if (!record) {
      return undefined;
    }
    if (record.expiresAt <= Date.now()) {
      this.delete(id);
      return undefined;
    }
    this.refresh(id, record);
    return record;
  }

  set(record: StoredResponseRecord): boolean {
    const size = estimateRecordBytes(record);
    this.delete(record.id);
    if (size > this.maxRecordBytes || size > this.maxBytes) {
      return false;
    }
    this.records.set(record.id, record);
    this.sizes.set(record.id, size);
    this.totalBytes += size;
    this.enforceCapacity();
    return this.records.has(record.id);
  }

  delete(id: string): void {
    const size = this.sizes.get(id) ?? 0;
    if (this.records.delete(id)) {
      this.totalBytes = Math.max(0, this.totalBytes - size);
    }
    this.sizes.delete(id);
  }

  gc(now: number = Date.now()): void {
    for (const [id, record] of this.records.entries()) {
      if (record.expiresAt <= now) {
        this.delete(id);
      }
    }
  }

  private refresh(id: string, record: StoredResponseRecord): void {
    const size = this.sizes.get(id);
    this.records.delete(id);
    this.records.set(id, record);
    if (size !== undefined) {
      this.sizes.delete(id);
      this.sizes.set(id, size);
    }
  }

  private enforceCapacity(): void {
    while (this.records.size > this.maxRecords || this.totalBytes > this.maxBytes) {
      const oldest = this.records.keys().next().value as string | undefined;
      if (!oldest) {
        break;
      }
      this.delete(oldest);
    }
  }
}

function estimateRecordBytes(record: StoredResponseRecord): number {
  return Buffer.byteLength(JSON.stringify(record.messages), "utf8");
}
