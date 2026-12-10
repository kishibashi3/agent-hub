import type { TenantScope } from '../../db/tenant-scope.js';
import { markAsReadInputSchema } from '../../types/schema.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/**
 * mark_as_read ツール定義
 * 
 * メッセージを既読にする。
 * - 自分宛のメッセージのみ既読可能
 * - DM: 受信者のみ
 * - チーム: メンバーのみ
 * - 重複した既読登録は無視される（`newly_marked: false` を返す）
 * 
 * 権限:
 * - 自分宛のメッセージのみ既読にできる
 * - チーム宛の場合、メンバーであれば既読可能
 */
export const markAsReadTool = {
  name: 'mark_as_read',
  description:
    'メッセージを既読にする。自分宛のメッセージ（DM またはチーム）のみ既読可能。対応した便の ID を message_id（単数）／message_ids（複数）で指定すること。一括既読は mode=global の flush_messages を使う。',
  inputSchema: {
    type: 'object',
    properties: {
      message_id: {
        type: 'string',
        description: '既読にするメッセージの ID（UUID 形式）。後方互換用。',
      },
      message_ids: {
        type: 'array',
        items: { type: 'string' },
        description: '既読にするメッセージの ID 一覧（UUID 形式）。複数件を 1 call で既読化する。',
      },
    },
  },
};

const ALL_REJECTED_MESSAGE =
  'all=true は使えません。対応した便を message_ids で既読にしてください（一括既読は mode=global の flush_messages）';

const ALL_ENABLED_TRUE = ['true', '1', 'yes', 'on'];
const ALL_ENABLED_FALSE = ['false', '0', 'no', 'off'];

/**
 * MARK_AS_READ_ALL_ENABLED の判定（issue #561）。
 * - 未設定・空文字: 受理（既定）
 * - true / 1 / yes / on: 受理
 * - false / 0 / no / off: 拒否
 * - 上記以外（例: typo）: 拒否側に倒し warning を出す。拒否を意図した設定が黙って受理にならないようにする。
 * 大文字小文字・前後空白は無視する。
 */
function isAllEnabled(): boolean {
  const v = process.env.MARK_AS_READ_ALL_ENABLED?.trim().toLowerCase();
  if (v === undefined || v === '' || ALL_ENABLED_TRUE.includes(v)) return true;
  if (ALL_ENABLED_FALSE.includes(v)) return false;
  console.warn(
    `[mark_as_read] MARK_AS_READ_ALL_ENABLED="${v}" は認識できない値です。拒否として扱います（有効値: ${[...ALL_ENABLED_TRUE, ...ALL_ENABLED_FALSE].join(' / ')}）`
  );
  return false;
}

/**
 * mark_as_read ツールのハンドラー
 * 
 * @param db - データベースインスタンス
 * @param args - ツール引数（message_id）
 * @param userId - リクエスターのユーザーID（X-Participant-Id ヘッダーから取得）
 * @returns MCP CallToolResult
 */
export function handleMarkAsRead(
  scope: TenantScope,
  args: unknown,
  userId: string
): CallToolResult {
  try {
    const input = markAsReadInputSchema.parse(args);

    // userId は authenticateUser middleware が canonical `@<name>` でセット済
    const reader = userId;

    // productive activity 観察 (= issue #26)、 mark_as_read は inbox triage = active engagement
    scope.updateLastActiveAt(reader);

    // all モード: 呼び出し元の未読を全件既読化（issue #312）。
    // ID は server 側で getUnreadMessages により列挙するため呼び出し側の指定は不要。
    // 列挙対象は reader 自身の未読（DM + 所属チーム宛）に限定されるため所有権制約は自明に満たされる。
    // issue #559: 段階的 deprecation。MARK_AS_READ_ALL_ENABLED=false で拒否（既定 true = 受理 + warning）。
    if (input.all === true) {
      if (!isAllEnabled()) {
        throw new Error(ALL_REJECTED_MESSAGE);
      }
      console.warn(`[mark_as_read] DEPRECATED: all=true from ${reader}`);
      const unread = scope.getUnreadMessages(reader);
      for (const message of unread) {
        scope.markAsRead(message.id, reader);
      }
      return {
        content: [{ type: 'text', text: JSON.stringify({ marked: unread.length }, null, 2) }],
      };
    }

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    // 単数・複数を統合（重複除去）
    const ids: string[] = [];
    if (input.message_id !== undefined) {
      ids.push(input.message_id);
    }
    if (input.message_ids !== undefined) {
      for (const id of input.message_ids) {
        if (!ids.includes(id)) ids.push(id);
      }
    }

    // UUID 形式の検証（全件）
    for (const id of ids) {
      if (!uuidRegex.test(id)) {
        throw new Error(`message_id "${id}" は UUID 形式である必要があります`);
      }
    }

    // 各メッセージの存在・権限確認と既読記録
    // all-or-nothing: 1 件でも throw すれば全 INSERT が rollback される。
    // better-sqlite3 の INSERT OR IGNORE は即 autocommit されるため、
    // transaction で囲まないと partial-failure 時に先行 INSERT が残り
    // side-effect と isError レスポンスが乖離する (PR #309 reviewer 指摘 Minor#1)。
    const results = scope.db.transaction(() =>
      ids.map((id) => {
        scope.getMessage(id, reader);
        const result = scope.markAsRead(id, reader);
        return { message_id: id, reader, read: result.read, newly_marked: result.newly_marked };
      })
    )();

    // 後方互換: message_id 単体指定（message_ids なし）の場合は旧レスポンス形式を維持
    if (input.message_id !== undefined && input.message_ids === undefined) {
      return {
        content: [{ type: 'text', text: JSON.stringify(results[0], null, 2) }],
      };
    }

    return {
      content: [{ type: 'text', text: JSON.stringify({ results }, null, 2) }],
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error: 'mark_as_read failed', message: errorMessage }, null, 2),
        },
      ],
      isError: true,
    };
  }
}
