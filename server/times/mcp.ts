import type express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Report, ReportInput, TimesStore } from './store.js';

/**
 * Report MCP Server: エージェントが分報を投稿するツール (post_report) を
 * Streamable HTTP で提供する。Claude Code は `--mcp-config` の headers に
 * `${PRONTELLA_TERM}` を展開して付けてくるので (2026-11-03 実測)、hook と同じ
 * `X-Deck-Term` ヘッダーで投稿元セッションを引き当てる。
 *
 * ステートレス運用 (リクエストごとに McpServer + transport を作る)。
 * セッション管理をしないので、サーバー再起動後も claude 側は再接続なしで投稿できる。
 */

const TEXT_MAX = 4_000;
const text = (max = TEXT_MAX) => z.string().max(max);

export interface TimesMcpDeps {
  store: TimesStore;
  /** PTY セッション id → cwd。Prontella 管理外 (不明な id) なら null。 */
  cwdOf: (term: string) => string | null;
  onReport: (report: Report) => void;
}

export function timesMcpHandler(deps: TimesMcpDeps): express.RequestHandler {
  return async (req, res, next) => {
    const term = req.get('X-Deck-Term') ?? '';
    const mcp = new McpServer({ name: 'prontella', version: '0' });
    mcp.registerTool(
      'post_report',
      {
        description:
          '分報を Prontella のタイムラインに投稿する。着手時・節目ごと・判断が要るとき、そして指示を終えたとき (state=done のまとめ) に呼ぶ。1 件は短く。',
        inputSchema: {
          state: z.enum(['working', 'done', 'blocked']).describe('working=作業中 / done=今の指示は完了 / blocked=進められない'),
          done: text().describe('本文 (1〜3 行)。working ならいま何をした・分かったか、done ならやったことの要約'),
          next: text().optional().describe('次にやること'),
          decision: text().optional().describe('人間に判断してほしいこと。選択肢があれば並べる'),
          blocker: text().optional().describe('ブロッカー'),
        },
      },
      async (args) => {
        const cwd = term ? deps.cwdOf(term) : null;
        if (!cwd) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'このセッションは Prontella の管理下にないため分報を投稿できません。' }],
          };
        }
        const input: ReportInput = {
          term,
          cwd,
          state: args.state,
          done: args.done,
          next: args.next ?? '',
          decision: args.decision ?? '',
          blocker: args.blocker ?? '',
        };
        const report = deps.store.insert(input);
        deps.onReport(report);
        return { content: [{ type: 'text', text: `分報を記録しました (#${report.id})。` }] };
      },
    );
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      // express.json が本文を読み終えているので、パース済みの body を渡す
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      next(err);
    }
  };
}
