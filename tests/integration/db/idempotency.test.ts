import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { openDatabase, withTransaction } from '../../../src/main/db/database';
import { runMigrations } from '../../../src/main/db/migration-runner';
import { McpIdempotencyRepository } from '../../../src/main/db/repositories/mcp-idempotency-repository';
import { canonicalizeJson } from '../../../src/shared/mcp';

function sha256Payload(payload: unknown): string {
  return createHash('sha256').update(canonicalizeJson(payload)).digest('hex');
}

describe('db mcp_idempotency_records transactional consistency', () => {
  it('stores and replays matching payload SHA-256 and rolls back cleanly on transaction error', () => {
    const db = openDatabase(':memory:');
    try {
      runMigrations(db, { dbPath: ':memory:' });
      const repo = new McpIdempotencyRepository(db);

      const payload = { title: '导出 CSV', targetRoleId: 'role-dev', prompt: '实现 CSV' };
      const hash = sha256Payload(payload);

      withTransaction(db, () => {
        repo.record({
          scopeType: 'session',
          scopeId: 'sess-1',
          toolName: 'create_requirement',
          idempotencyKey: 'req-key-1',
          payloadSha256: hash,
          status: 'completed',
          responseJson: JSON.stringify({ requirementId: 1 }),
        });
      });

      const found = repo.find('session', 'sess-1', 'create_requirement', 'req-key-1');
      expect(found).not.toBeNull();
      expect(found?.payloadSha256).toBe(sha256Payload({ prompt: '实现 CSV', targetRoleId: 'role-dev', title: '导出 CSV' }));

      // Rollback leaves no record
      expect(() =>
        withTransaction(db, () => {
          repo.record({
            scopeType: 'session',
            scopeId: 'sess-1',
            toolName: 'create_requirement',
            idempotencyKey: 'req-key-rollback',
            payloadSha256: hash,
            status: 'completed',
            responseJson: JSON.stringify({ requirementId: 2 }),
          });
          throw new Error('boom');
        }),
      ).toThrow('boom');

      expect(
        repo.find('session', 'sess-1', 'create_requirement', 'req-key-rollback'),
      ).toBeNull();
    } finally {
      db.close();
    }
  });
});
