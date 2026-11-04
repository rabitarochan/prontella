import type express from 'express';
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Report, ReportInput, ReportOrigin, ReportState, TimesStore } from './store.js';

/**
 * Report MCP Server: エージェントが分報を投稿するツール (post_report)。経路は 2 つ:
 *  - PTY セッション (`claude --mcp-config`): Streamable HTTP (timesMcpHandler)。Claude Code は
 *    headers の `${PRONTELLA_TERM}` を展開して付けてくるので (2026-11-03 実測)、hook と同じ
 *    `X-Deck-Term` ヘッダーで投稿元セッションを引き当てる。
 *  - SDK チャットセッション: in-process の createSdkMcpServer (timesSdkMcpServer)。
 *    セッション id と cwd は生成時に確定しているので引き当て不要。
 * ツール定義 (説明・スキーマ・本体 postReport) は両経路で共有する。
 *
 * HTTP 側はステートレス運用 (リクエストごとに McpServer + transport を作る)。
 * セッション管理をしないので、サーバー再起動後も claude 側は再接続なしで投稿できる。
 */

const TEXT_MAX = 4_000;
const text = (max = TEXT_MAX) => z.string().max(max);

export const POST_REPORT_DESCRIPTION =
  '分報を Prontella のタイムラインに投稿する。着手時・節目ごと・判断が要るとき、そして指示を終えたとき (state=done のまとめ) に呼ぶ。1 件は短く。';

export const POST_REPORT_SCHEMA = {
  state: z.enum(['working', 'done', 'blocked']).describe('working=作業中 / done=今の指示は完了 / blocked=進められない'),
  done: text().describe('本文 (1〜3 行)。working ならいま何をした・分かったか、done ならやったことの要約'),
  next: text().optional().describe('次にやること'),
  decision: text().optional().describe('人間に判断してほしいこと。選択肢があれば並べる'),
  blocker: text().optional().describe('ブロッカー'),
};

export interface PostReportArgs {
  state: ReportState;
  done: string;
  next?: string;
  decision?: string;
  blocker?: string;
}

export interface TimesDeps {
  store: TimesStore;
  onReport: (report: Report) => void;
}

/** ツール本体。origin が null (Prontella 管理外のセッション) ならツールエラー。 */
export function postReport(deps: TimesDeps, term: string, origin: ReportOrigin | null, args: PostReportArgs): CallToolResult {
  if (!origin) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'このセッションは Prontella の管理下にないため分報を投稿できません。' }],
    };
  }
  const input: ReportInput = {
    term,
    cwd: origin.cwd,
    kind: origin.kind,
    title: origin.title,
    state: args.state,
    done: args.done,
    next: args.next ?? '',
    decision: args.decision ?? '',
    blocker: args.blocker ?? '',
  };
  const report = deps.store.insert(input);
  deps.onReport(report);
  return { content: [{ type: 'text', text: `分報を記録しました (#${report.id})。` }] };
}

export interface TimesMcpDeps extends TimesDeps {
  /** PTY セッション id → 投稿元 (cwd / 種別 / 今のタイトル)。Prontella 管理外 (不明な id) なら null。 */
  originOf: (term: string) => ReportOrigin | null;
}

export function timesMcpHandler(deps: TimesMcpDeps): express.RequestHandler {
  return async (req, res, next) => {
    const term = req.get('X-Deck-Term') ?? '';
    const mcp = new McpServer({ name: 'prontella', version: '0' });
    mcp.registerTool(
      'post_report',
      { description: POST_REPORT_DESCRIPTION, inputSchema: POST_REPORT_SCHEMA },
      async (args) => postReport(deps, term, term ? deps.originOf(term) : null, args),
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

/**
 * SDK チャットセッションに載せる in-process 版。alwaysLoad を立てないとツールが
 * tool search の裏に遅延され、モデルの目に入らない。
 */
export function timesSdkMcpServer(deps: TimesDeps, term: string, origin: () => ReportOrigin): McpSdkServerConfigWithInstance {
  // origin は投稿のたびに読む (タイトルはセッション中に変わる)
  return createSdkMcpServer({
    name: 'prontella',
    version: '0',
    alwaysLoad: true,
    tools: [tool('post_report', POST_REPORT_DESCRIPTION, POST_REPORT_SCHEMA, async (args) => postReport(deps, term, origin(), args))],
  });
}
