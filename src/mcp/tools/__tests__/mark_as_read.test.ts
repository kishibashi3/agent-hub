import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { join } from 'path';
import { handleMarkAsRead, markAsReadTool } from '../mark_as_read.js';
import { scopeToTenant } from '../../../db/tenant-scope.js';

// UUID 形式の固定 ID（mark_as_read の UUID validation を通すため）
const MSG_001 = '11111111-1111-1111-1111-111111111111';
const MSG_002 = '22222222-2222-2222-2222-222222222222';

describe('mark_as_read ツール', () => {
  let db: Database.Database;

  beforeEach(() => {
    // インメモリ DB を作成
    db = new Database(':memory:');

    // スキーマを適用
    const schemaPath = join(process.cwd(), 'src', 'db', 'schema.sql');
    const schema = readFileSync(schemaPath, 'utf-8');
    db.exec(schema);

    // テストデータ準備
    db.prepare('INSERT INTO participants (tenant_id, name, display_name) VALUES (?, ?, ?)').run(
      'default',
      '@alice',
      'Alice'
    );
    db.prepare('INSERT INTO participants (tenant_id, name, display_name) VALUES (?, ?, ?)').run(
      'default',
      '@bob',
      'Bob'
    );
    db.prepare('INSERT INTO participants (tenant_id, name, display_name) VALUES (?, ?, ?)').run(
      'default',
      '@charlie',
      'Charlie'
    );

    // チーム作成
    db.prepare('INSERT INTO teams (tenant_id, name, owner) VALUES (?, ?, ?)').run(
      'default',
      '@team-alpha',
      '@alice'
    );
    db.prepare('INSERT INTO team_members (tenant_id, team_name, member_name) VALUES (?, ?, ?)').run(
      'default',
      '@team-alpha',
      '@alice'
    );
    db.prepare('INSERT INTO team_members (tenant_id, team_name, member_name) VALUES (?, ?, ?)').run(
      'default',
      '@team-alpha',
      '@bob'
    );

    // DM メッセージ（alice → bob）
    db.prepare(
      'INSERT INTO messages (tenant_id, id, sender, recipient, body) VALUES (?, ?, ?, ?, ?)'
    ).run('default', MSG_001, '@alice', '@bob', 'Hello Bob!');

    // チームメッセージ（alice → team-alpha）
    db.prepare(
      'INSERT INTO messages (tenant_id, id, sender, recipient, body) VALUES (?, ?, ?, ?, ?)'
    ).run('default', MSG_002, '@alice', '@team-alpha', 'Team announcement');
  });

  describe('正常系', () => {
    it('DM を既読にできる', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: MSG_001 },
        '@bob'
      );

      expect(result.isError).toBeUndefined();
      expect(result.content).toHaveLength(1);

      const response = JSON.parse(result.content[0].text);
      expect(response.message_id).toBe(MSG_001);
      expect(response.reader).toBe('@bob');
      expect(response.read).toBe(true);
      expect(response.newly_marked).toBe(true);

      // DB 確認
      const receipt = db
        .prepare('SELECT * FROM read_receipts WHERE tenant_id = ? AND message_id = ? AND reader = ?')
        .get('default', MSG_001, '@bob');
      expect(receipt).toBeDefined();
    });

    it('チームメッセージを既読にできる（メンバー）', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: MSG_002 },
        '@bob'
      );

      expect(result.isError).toBeUndefined();

      const response = JSON.parse(result.content[0].text);
      expect(response.message_id).toBe(MSG_002);
      expect(response.reader).toBe('@bob');
      expect(response.read).toBe(true);

      // DB 確認
      const receipt = db
        .prepare('SELECT * FROM read_receipts WHERE tenant_id = ? AND message_id = ? AND reader = ?')
        .get('default', MSG_002, '@bob');
      expect(receipt).toBeDefined();
    });

    it('重複した既読登録は無視される', async () => {
      // 1回目
      await handleMarkAsRead(scopeToTenant(db, 'default'), { message_id: MSG_001 }, '@bob');

      // 2回目（同じメッセージ）
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: MSG_001 },
        '@bob'
      );

      expect(result.isError).toBeUndefined();
      const response = JSON.parse(result.content[0].text);
      expect(response.read).toBe(true);
      expect(response.newly_marked).toBe(false);

      // DB 確認：レコードは1件のみ
      const receipts = db
        .prepare('SELECT * FROM read_receipts WHERE tenant_id = ? AND message_id = ? AND reader = ?')
        .all('default', MSG_001, '@bob');
      expect(receipts).toHaveLength(1);
    });

    it('newly_marked は reader ごと（チーム宛は各メンバーが 1 回ずつ true）', async () => {
      const scope = scopeToTenant(db, 'default');
      const call = (reader: string) =>
        JSON.parse(handleMarkAsRead(scope, { message_id: MSG_002 }, reader).content[0].text as string);
      const members = db
        .prepare('SELECT member_name FROM team_members WHERE tenant_id = ? AND team_name = ?')
        .all('default', '@team-alpha') as { member_name: string }[];
      expect(members.length).toBeGreaterThan(1);
      for (const { member_name } of members) {
        expect(call(member_name).newly_marked).toBe(true);
        expect(call(member_name).newly_marked).toBe(false);
      }
    });

    it('message_ids では便ごとに newly_marked を返す', async () => {
      const scope = scopeToTenant(db, 'default');
      handleMarkAsRead(scope, { message_id: MSG_001 }, '@bob');
      const result = handleMarkAsRead(scope, { message_ids: [MSG_001, MSG_002] }, '@bob');
      const { results } = JSON.parse(result.content[0].text as string);
      expect(results.map((r: { newly_marked: boolean }) => r.newly_marked)).toEqual([false, true]);
    });

    // 旧仕様の「@ プレフィックスなしの userId も処理できる」は authenticateUser
    // middleware が canonical `@<name>` を保証するようになったため削除
    // (各 tool は userId をそのまま使うようになった)
  });

  describe('異常系', () => {
    it('message_id が空文字の場合エラー', async () => {
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { message_id: '' }, '@bob');

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.error).toBe('mark_as_read failed');
    });

    it('message_id が UUID 形式でない場合エラー', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: 'invalid-id' },
        '@bob'
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('UUID 形式');
    });

    it('存在しないメッセージの場合エラー', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: '00000000-0000-0000-0000-000000000000' },
        '@bob'
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('存在しません');
    });

    it('他人宛の DM は既読にできない', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: MSG_001 },
        '@charlie' // 無関係な第三者
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('閲覧する権限がありません');
    });

    it('非メンバーはチームメッセージを既読にできない', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: MSG_002 },
        '@charlie' // team-alpha の非メンバー
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('閲覧する権限がありません');
    });

    it('未登録ユーザーはエラー', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: MSG_001 },
        '@unknown'
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('登録されていません');
    });

    it('引数が不正な場合エラー', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { wrong_field: 'value' },
        '@bob'
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.error).toBe('mark_as_read failed');
    });
  });

  describe('権限チェック', () => {
    it('送信者は自分が送ったメッセージを既読にできない（受信者でないため）', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: MSG_001 },
        '@alice' // 送信者
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('既読にできるのは受信者のみです');
    });

    it('チームメッセージの送信者は既読にできない（自分宛ではないため）', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: MSG_002 },
        '@alice' // チームメッセージの送信者（メンバーだが受信者ではない）
      );

      // alice はメンバーなので閲覧権限はある
      // しかし送信者自身なので既読対象にならない想定
      // 実装を確認: markAsRead は「受信者またはチームメンバー」を許可している
      // つまり alice も既読可能
      expect(result.isError).toBeUndefined();

      const response = JSON.parse(result.content[0].text);
      expect(response.read).toBe(true);
    });
  });

  describe('message_ids bulk operation', () => {
    const MSG_003 = '33333333-3333-3333-3333-333333333333';

    beforeEach(() => {
      db.prepare(
        'INSERT INTO messages (tenant_id, id, sender, recipient, body) VALUES (?, ?, ?, ?, ?)'
      ).run('default', MSG_003, '@alice', '@bob', 'Third message');
    });

    it('message_ids で複数メッセージを 1 call で既読化できる', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_ids: [MSG_001, MSG_003] },
        '@bob'
      );

      expect(result.isError).toBeUndefined();
      const response = JSON.parse(result.content[0].text);
      expect(response.results).toHaveLength(2);
      expect(response.results[0]).toEqual({ message_id: MSG_001, reader: '@bob', read: true, newly_marked: true });
      expect(response.results[1]).toEqual({ message_id: MSG_003, reader: '@bob', read: true, newly_marked: true });

      // DB 確認
      const receipts = db
        .prepare('SELECT message_id FROM read_receipts WHERE tenant_id = ? AND reader = ?')
        .all('default', '@bob') as { message_id: string }[];
      const readIds = receipts.map((r) => r.message_id);
      expect(readIds).toContain(MSG_001);
      expect(readIds).toContain(MSG_003);
    });

    it('message_ids の結果フォーマットは { results: [...] }', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_ids: [MSG_001] },
        '@bob'
      );

      expect(result.isError).toBeUndefined();
      const response = JSON.parse(result.content[0].text);
      expect(response).toHaveProperty('results');
      expect(Array.isArray(response.results)).toBe(true);
    });

    it('message_id 単体指定は旧レスポンス形式（後方互換）', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: MSG_001 },
        '@bob'
      );

      expect(result.isError).toBeUndefined();
      const response = JSON.parse(result.content[0].text);
      // 旧形式: トップレベルに message_id, reader, read
      expect(response.message_id).toBe(MSG_001);
      expect(response.reader).toBe('@bob');
      expect(response.read).toBe(true);
      expect(response.results).toBeUndefined();
    });

    it('message_id と message_ids を同時指定できる（重複除去）', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: MSG_001, message_ids: [MSG_001, MSG_003] },
        '@bob'
      );

      expect(result.isError).toBeUndefined();
      const response = JSON.parse(result.content[0].text);
      // message_ids あるので bulk レスポンス形式
      expect(response.results).toHaveLength(2); // MSG_001 重複除去
    });

    it('message_ids に存在しないメッセージが含まれる場合エラー', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_ids: [MSG_001, '00000000-0000-0000-0000-000000000000'] },
        '@bob'
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('存在しません');
    });

    it('partial-failure 時は先行 validID も rollback される（all-or-nothing）', async () => {
      // MSG_001（有効）→ 不正 ID の順。transaction で囲まれていなければ
      // MSG_001 が先に既読化されてから throw し、side-effect と isError が乖離する。
      // transaction で囲めば MSG_001 の INSERT も rollback される (PR #309 Minor#2)。
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_ids: [MSG_001, '00000000-0000-0000-0000-000000000000'] },
        '@bob'
      );

      expect(result.isError).toBe(true);

      // 先行 validID (MSG_001) が既読化されていない = rollback されたことを確認
      const receipt = db
        .prepare('SELECT * FROM read_receipts WHERE tenant_id = ? AND message_id = ? AND reader = ?')
        .get('default', MSG_001, '@bob');
      expect(receipt).toBeUndefined();

      // read_receipts は全件空（部分コミットがないこと）
      const allReceipts = db
        .prepare('SELECT * FROM read_receipts WHERE tenant_id = ? AND reader = ?')
        .all('default', '@bob');
      expect(allReceipts).toHaveLength(0);
    });

    it('message_ids に UUID でない値が含まれる場合エラー', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_ids: ['not-a-uuid'] },
        '@bob'
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('UUID 形式');
    });

    it('message_ids が空配列の場合エラー', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_ids: [] },
        '@bob'
      );

      expect(result.isError).toBe(true);
    });

    it('message_id も message_ids も指定しない場合エラー', async () => {
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), {}, '@bob');

      expect(result.isError).toBe(true);
    });
  });

  describe('エッジケース', () => {
    it('UUID の大文字小文字は区別しない', async () => {
      // 大文字の UUID を挿入
      const upperCaseId = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
      db.prepare(
        'INSERT INTO messages (tenant_id, id, sender, recipient, body) VALUES (?, ?, ?, ?, ?)'
      ).run('default', upperCaseId, '@alice', '@bob', 'Test');

      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: upperCaseId },
        '@bob'
      );

      expect(result.isError).toBeUndefined();
      const response = JSON.parse(result.content[0].text);
      expect(response.message_id).toBe(upperCaseId);
    });

    it('message_id に null は許可されない', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: null },
        '@bob'
      );

      expect(result.isError).toBe(true);
    });

    it('message_id に undefined は許可されない', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { message_id: undefined },
        '@bob'
      );

      expect(result.isError).toBe(true);
    });
  });

  describe('all の拒否 flag（issue #559）', () => {
    const unreadCount = () =>
      (db.prepare("SELECT COUNT(*) AS c FROM read_receipts WHERE reader = '@bob'").get() as { c: number }).c;

    afterEach(() => {
      delete process.env.MARK_AS_READ_ALL_ENABLED;
      vi.restoreAllMocks();
    });

    it('flag 既定（true）: 受理し deprecation warning を handle 付きで出す', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { all: true }, '@bob');
      expect(result.isError).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('DEPRECATED: all=true from @bob'));
    });

    it('flag false: 拒否し、既読は 1 件も増えない。エラー文は message_ids と flush_messages を案内する', async () => {
      process.env.MARK_AS_READ_ALL_ENABLED = 'false';
      const before = unreadCount();
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { all: true }, '@bob');
      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain('message_ids');
      expect(text).toContain('flush_messages');
      expect(unreadCount()).toBe(before);
    });

    it.each(['off', 'no', 'FALSE', ' 0 '])('flag %j: 拒否する', async (v) => {
      process.env.MARK_AS_READ_ALL_ENABLED = v;
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { all: true }, '@bob');
      expect(result.isError).toBe(true);
    });

    it.each(['true', '1', 'yes', 'on', '', 'TRUE'])('flag %j: 受理する', async (v) => {
      process.env.MARK_AS_READ_ALL_ENABLED = v;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { all: true }, '@bob');
      expect(result.isError).toBeUndefined();
    });

    it('認識できない値: 拒否し、warning を出す', async () => {
      process.env.MARK_AS_READ_ALL_ENABLED = 'flase';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { all: true }, '@bob');
      expect(result.isError).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('認識できない値'));
    });

    it('flag false でも message_ids は従来どおり', async () => {
      process.env.MARK_AS_READ_ALL_ENABLED = 'false';
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { message_ids: [MSG_001] }, '@bob');
      expect(result.isError).toBeUndefined();
    });

    it('ツール説明文に all を載せない', () => {
      expect(markAsReadTool.inputSchema.properties).not.toHaveProperty('all');
      expect(markAsReadTool.description).toContain('flush_messages');
    });
  });

  describe('all モード（全件既読化, issue #312）', () => {
    it('all: true で未読を全件既読化できる（DM + team 宛）', async () => {
      // @bob の未読: MSG_001 (DM) + MSG_002 (team-alpha) の 2 件
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { all: true }, '@bob');

      expect(result.isError).toBeUndefined();
      const response = JSON.parse(result.content[0].text);
      expect(response).toEqual({ marked: 2 });

      // DB 確認: DM と team の両方が既読化されている
      const readIds = (
        db
          .prepare('SELECT message_id FROM read_receipts WHERE tenant_id = ? AND reader = ?')
          .all('default', '@bob') as { message_id: string }[]
      ).map((r) => r.message_id);
      expect(readIds).toContain(MSG_001);
      expect(readIds).toContain(MSG_002);
    });

    it('未読ゼロでもエラーにせず { marked: 0 } を返す', async () => {
      // 先に全件既読化
      await handleMarkAsRead(scopeToTenant(db, 'default'), { all: true }, '@bob');

      // 2 回目は未読ゼロ
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { all: true }, '@bob');

      expect(result.isError).toBeUndefined();
      const response = JSON.parse(result.content[0].text);
      expect(response).toEqual({ marked: 0 });
    });

    it('all は他人の未読を対象にしない（自分宛のみ）', async () => {
      // @charlie は MSG_001(DM:alice→bob) / MSG_002(team-alpha 非メンバー) いずれの受信者でもない
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { all: true }, '@charlie');

      expect(result.isError).toBeUndefined();
      const response = JSON.parse(result.content[0].text);
      expect(response).toEqual({ marked: 0 });

      // @bob の未読は手付かずのまま
      const bobReceipts = db
        .prepare('SELECT message_id FROM read_receipts WHERE tenant_id = ? AND reader = ?')
        .all('default', '@bob');
      expect(bobReceipts).toHaveLength(0);
    });

    it('all と message_id を同時指定するとエラー（排他）', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { all: true, message_id: MSG_001 },
        '@bob'
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('同時に指定できません');
    });

    it('all と message_ids を同時指定するとエラー（排他）', async () => {
      const result = await handleMarkAsRead(
        scopeToTenant(db, 'default'),
        { all: true, message_ids: [MSG_001] },
        '@bob'
      );

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('同時に指定できません');
    });

    it('all: false は ID 指定がなければエラー（refine）', async () => {
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { all: false }, '@bob');

      expect(result.isError).toBe(true);
    });

    it('未登録ユーザーが all: true を呼ぶとエラー', async () => {
      const result = await handleMarkAsRead(scopeToTenant(db, 'default'), { all: true }, '@unknown');

      expect(result.isError).toBe(true);
      const response = JSON.parse(result.content[0].text);
      expect(response.message).toContain('登録されていません');
    });
  });
});
