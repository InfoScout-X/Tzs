/** Synthetic Session v4 logs carrying secrets and machine paths, shared by the specs. */

import { homedir, userInfo } from 'node:os'

export const HOME = homedir()
export const USER = userInfo().username

/** A credential shaped like a live provider key. */
export const API_KEY = 'sk-live-9f8e7d6c5b4a39281706'

/** Session cwd outside the home directory, as a real checkout usually is. */
export const WORKSPACE = 'D:\\srv\\eval-workspace'

interface Step {
  readonly text: string
  readonly calls: readonly { readonly name: string; readonly args: Record<string, unknown> }[]
  readonly answer: string
}

interface TurnSpec {
  readonly prompt: string
  readonly steps: readonly Step[]
}

/** Six multi-step turns; the first two leak a key and the recorder's home path. */
const TURNS: readonly TurnSpec[] = [
  {
    prompt: `读取 ${HOME}\\project\\src\\main.ts 并跑门禁，key 用 ${API_KEY}`,
    steps: [
      {
        text: `先看目录结构。令牌 ${API_KEY} 只读。`,
        calls: [{ name: 'pwsh', args: { command: `Get-ChildItem ${HOME}\\project` } }],
        answer: '',
      },
      {
        text: '再读入口文件。',
        calls: [{ name: 'read', args: { path: `${HOME}\\project\\src\\main.ts` } }],
        answer: '主入口已确认，依赖只剩内置模块。',
      },
    ],
  },
  {
    prompt: '跑一遍全仓类型检查',
    steps: [
      {
        text: '先确认 node 版本。',
        calls: [{ name: 'pwsh', args: { command: 'node -v' } }],
        answer: '',
      },
      {
        text: '再跑 tsc。',
        calls: [
          { name: 'pwsh', args: { command: `cd ${WORKSPACE}; node node_modules/typescript/bin/tsc -p tsconfig.host.json` } },
        ],
        answer: '类型检查通过，零错误。',
      },
      {
        text: '最后跑 lint。',
        calls: [{ name: 'pwsh', args: { command: `cd ${WORKSPACE}; node node_modules/oxlint/bin/oxlint .` } }],
        answer: '静态检查全部通过。',
      },
    ],
  },
  {
    prompt: '把 config 里的 api_key 换成环境变量读取',
    steps: [
      {
        text: '先读 config。',
        calls: [{ name: 'read', args: { path: `${HOME}\\project\\config.json` } }],
        answer: '',
      },
      {
        text: '改完再确认没有明文。',
        calls: [
          { name: 'edit', args: { path: `${HOME}\\project\\config.json`, find: API_KEY, replace: 'process.env.KEY' } },
        ],
        answer: '配置已改为从环境变量读取，明文已移除。',
      },
    ],
  },
  {
    prompt: `以 ${USER} 账号跑一次冒烟测试`,
    steps: [
      {
        text: '先列出测试文件。',
        calls: [{ name: 'pwsh', args: { command: `Get-ChildItem ${HOME}\\project\\tests -Filter *.spec.ts` } }],
        answer: '',
      },
      {
        text: '跑冒烟。',
        calls: [{ name: 'pwsh', args: { command: 'node node_modules/vitest/vitest.mjs run --maxWorkers=1' } }],
        answer: '',
      },
      {
        text: '汇总结果。',
        calls: [{ name: 'read', args: { path: `${HOME}\\project\\coverage\\summary.txt` } }],
        answer: '冒烟用例 12 条全部通过。',
      },
    ],
  },
  {
    prompt: '对比 baseline 报告和本次报告',
    steps: [
      {
        text: '先读基线。',
        calls: [{ name: 'read', args: { path: `${HOME}\\project\\baseline.eval.json` } }],
        answer: '',
      },
      {
        text: '再读本次结果并比较。',
        calls: [
          { name: 'read', args: { path: `${HOME}\\project\\current.eval.json` } },
          { name: 'pwsh', args: { command: 'node -e "0"' } },
        ],
        answer: '对比完成：无退化，门禁放行。',
      },
    ],
  },
  {
    prompt: '提交改动并推送分支',
    steps: [
      {
        text: '先看状态。',
        calls: [{ name: 'pwsh', args: { command: 'git status --short' } }],
        answer: '',
      },
      {
        text: '提交并推送。',
        calls: [{ name: 'pwsh', args: { command: 'git commit -am "feat: eval harness"; git push' } }],
        answer: '提交已推送，工作区干净。',
      },
    ],
  },
]

let seq = 0
let clock = 1796200000000

function nextSeq(): number {
  seq += 1
  return seq
}

function nextTime(): number {
  clock += 4000
  return clock
}

function callId(index: number): string {
  return `call_${index.toString(16).padStart(24, '0')}`
}

/** Build the JSONL text of a synthetic Session v4 log. */
export function buildSessionJsonl(): string {
  seq = 0
  clock = 1796200000000
  const lines: string[] = []
  lines.push(
    JSON.stringify({
      type: 'session',
      version: 4,
      id: 'session-evalfixture',
      createdAt: clock,
      cwd: WORKSPACE,
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'standard',
    }),
  )
  let turn = 0
  for (const spec of TURNS) {
    turn += 1
    lines.push(JSON.stringify({ type: 'turn/start', seq: nextSeq(), time: nextTime(), data: { turn } }))
    // Synthetic context arrives before the human prompt; extraction must skip it.
    lines.push(
      JSON.stringify({
        type: 'user/message',
        seq: nextSeq(),
        time: nextTime(),
        data: {
          content: [{ type: 'text', text: `Time sampled while preparing turn ${turn}` }],
          source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'now', text: '2026-12-03' }] },
          role: 'user',
          id: `msg-ctx-${turn}`,
        },
        surfaceOp: 'append',
      }),
    )
    lines.push(
      JSON.stringify({
        type: 'user/message',
        seq: nextSeq(),
        time: nextTime(),
        data: {
          content: [{ type: 'text', text: spec.prompt }],
          source: { kind: 'user', rpcId: `rpc-${turn}`, clientTimeZone: 'Asia/Shanghai' },
          role: 'user',
          id: `msg-${turn}`,
        },
        surfaceOp: 'append',
      }),
    )
    let step = 0
    let index = 0
    for (const stage of spec.steps) {
      step += 1
      const calls = stage.calls.map((call) => {
        index += 1
        return { ...call, id: callId(index) }
      })
      const content: unknown[] = [{ type: 'reasoning', text: stage.text }]
      if (stage.answer.length > 0) content.push({ type: 'text', text: stage.answer })
      for (const call of calls) {
        content.push({
          type: 'tool-call',
          id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.args),
        })
      }
      lines.push(
        JSON.stringify({
          type: 'assistant/message',
          seq: nextSeq(),
          time: nextTime(),
          data: {
            turn,
            step,
            message: {
              role: 'assistant',
              content,
              source: { kind: 'model', provider: 'stub', model: 'stub-1', replayState: {} },
              id: `assistant-${turn}-${step}`,
            },
          },
          surfaceOp: 'append',
        }),
      )
      for (const call of calls) {
        lines.push(
          JSON.stringify({
            type: 'tool/call',
            seq: nextSeq(),
            time: nextTime(),
            data: { turn, step, callId: call.id, name: call.name, arguments: JSON.stringify(call.args) },
          }),
        )
        const output =
          call.name === 'read'
            ? `file at ${HOME}\\project\\...\nkey=${API_KEY}\n`
            : `ran ${String(call.args['command'] ?? '')} in ${WORKSPACE}\n`
        lines.push(
          JSON.stringify({
            type: 'tool/result',
            seq: nextSeq(),
            time: nextTime(),
            data: {
              turn,
              step,
              message: {
                role: 'tool',
                source: { kind: 'tool', callId: call.id },
                toolCallId: call.id,
                content: [{ type: 'text', text: output }],
                isError: false,
                id: `result-${call.id}`,
              },
            },
            sourceEventSeqs: [nextSeq()],
            surfaceOp: 'append',
          }),
        )
      }
    }
    lines.push(
      JSON.stringify({
        type: 'turn/end',
        seq: nextSeq(),
        time: nextTime(),
        data: { turn, reason: { kind: 'completed' } },
      }),
    )
  }
  return `${lines.join('\n')}\n`
}
