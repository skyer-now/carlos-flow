// read-artifact 领域：工件句柄的按行切片读取（从 verify.js 拆出，行为不变）。
import { ok, fail, FLOW_HOME } from './shared.js'
import { createHash } from 'node:crypto'
import { resolveArtifactForRead, resolveArtifactForHandle } from '../verify-output.js'

const TOOLS = [
  {
    name: 'flow_read_artifact',
    description:
      '读取已句柄化落盘的工件日志切片（如 verify 输出或超大测试日志）。' +
      '用于 Agent 按需 range fetch 局部日志，避免全量大对象撑爆上下文。' +
      'artifact_uri 支持宿主会话的既有路径句柄（须有可信会话上下文）或不透明句柄 ' +
      'carlos-artifact://<64位十六进制>（来自 output_metadata.artifact.handle，CLI/直连可用）；' +
      '不透明句柄不泄露路径、只读取签发时登记的工件文件，防跨会话与路径穿越。',
    inputSchema: {
      type: 'object',
      properties: {
        artifact_uri: {
          type: 'string',
          description: '工件句柄路径/URI 或 output_metadata.artifact.handle 返回的不透明句柄（carlos-artifact://<64位十六进制>）',
        },
        stream: {
          type: 'string',
          enum: ['stdout', 'stderr', 'both', 'raw'],
          description: '可选输出流（默认按 stdout/stderr/raw 顺序自动匹配第一非空流；传 stderr 可读取错误输出）',
        },
        maxBytes: {
          type: 'integer',
          description: '单次读取响应的最大字节预算（默认 64KB，最高 512KB）',
        },
        byteOffset: {
          type: 'integer',
          description: '在单行超长时从该字节偏移量续读（0-indexed）',
        },
        offset: {
          type: 'integer',
          description: '从第几行开始读取（0-indexed，默认 0）',
        },
        limit: {
          type: 'integer',
          description: '最多读取多少行（默认 100）',
        },
      },
      required: ['artifact_uri'],
    },
    handler: async (args, context) => {
      try {
        const a = args || {}
        const requestedUri = String(a.artifact_uri || '').trim()
        if (!requestedUri) return fail('未指定 artifact_uri')
        // 会话身份只取宿主注入的 context.session_id（传输位置可信，非加密认证）。
        // 路径读取仍要求可信会话身份；不透明句柄由插件签发并由句柄自身授权，
        // CLI 直连没有 carlosContext 时只能走不透明句柄，不能拿路径绕过。
        const trustedSessionId =
          context && typeof context.session_id === 'string' && context.session_id.trim()
            ? context.session_id
            : null
        const hashSession = (sid) => createHash('sha256').update(String(sid)).digest('hex')
        let resolved
        if (requestedUri.startsWith('carlos-artifact://')) {
          resolved = resolveArtifactForHandle({ uri: requestedUri, flowHome: FLOW_HOME })
          if (resolved.ok !== true) return fail('读取工件被拒绝：' + resolved.error)
          if (trustedSessionId && resolved.session_sha256 !== hashSession(trustedSessionId)) {
            return fail('该工件句柄不属于当前会话，拒绝读取')
          }
          if (a.sessionId !== undefined && a.sessionId !== null) {
            if (trustedSessionId && a.sessionId !== trustedSessionId) {
              return fail('会话身份与调用上下文不一致，拒绝读取工件')
            }
            if (!trustedSessionId && resolved.session_sha256 !== hashSession(a.sessionId)) {
              return fail('会话身份与工件句柄归属不一致，拒绝读取')
            }
          }
        } else {
          if (!trustedSessionId) {
            return fail(
              '缺少可信会话身份：路径句柄只允许经宿主调用（carlosContext.session_id）时读取；' +
                'CLI 直连请改用 output_metadata.artifact.handle 返回的不透明句柄（carlos-artifact://...）。',
            )
          }
          // 显式 sessionId 优先是全局既有策略，这里不改它；但与本工具的可信身份不一致即拒，
          // 否则调用方可以自报别人的会话 id 越权读取。
          if (a.sessionId !== undefined && a.sessionId !== null && a.sessionId !== trustedSessionId) {
            return fail('会话身份与调用上下文不一致，拒绝读取工件')
          }
          // 安全边界：只允许读本插件为本会话生成的工件；目录外/跨会话/链接一律拒。
          resolved = resolveArtifactForRead({
            uri: requestedUri,
            flowHome: FLOW_HOME,
            sessionId: trustedSessionId,
          })
          if (resolved.ok !== true) return fail('读取工件被拒绝：' + resolved.error)
        }
        const filePath = resolved.path
        const fsMod = await import('node:fs')
        const content = fsMod.readFileSync(filePath, 'utf8')
        let parsed
        try {
          parsed = JSON.parse(content)
        } catch {
          parsed = { raw: content }
        }

        const chosenStream = String(a.stream || '').trim().toLowerCase()
        let textToSlice = ''
        if (chosenStream === 'stderr') {
          textToSlice = parsed.stderr || ''
        } else if (chosenStream === 'stdout') {
          textToSlice = parsed.stdout || ''
        } else if (chosenStream === 'both') {
          textToSlice = [parsed.stdout, parsed.stderr].filter(Boolean).join('\n')
        } else if (chosenStream === 'raw') {
          textToSlice = parsed.raw || content
        } else {
          // 默认兼容旧行为：按 stdout -> stderr -> raw -> content 降级
          textToSlice = parsed.stdout || parsed.stderr || parsed.raw || content
        }

        const lines = String(textToSlice).split(/\r?\n/)
        const offset = Number.isInteger(a.offset) && a.offset >= 0 ? a.offset : 0
        const limit = Number.isInteger(a.limit) && a.limit > 0 ? a.limit : 100
        const maxBytesBudget = Number.isInteger(a.maxBytes) && a.maxBytes > 0
          ? Math.min(a.maxBytes, 512 * 1024)
          : 64 * 1024 // 默认单次响应预算 64KB
        const byteOffset = Number.isInteger(a.byteOffset) && a.byteOffset >= 0 ? a.byteOffset : 0

        const slice = []
        let currentBytes = 0
        let nextByteOffset = null
        let reachedBudget = false
        let returnedLinesCount = 0

        for (let i = offset; i < lines.length && returnedLinesCount < limit; i++) {
          let line = lines[i]
          let lineBuf = Buffer.from(line, 'utf8')

          // 若指定了行内起始字节偏移量（通常针对超长单行）
          if (slice.length === 0 && byteOffset > 0 && byteOffset < lineBuf.length) {
            lineBuf = lineBuf.subarray(byteOffset)
            line = lineBuf.toString('utf8')
          }

          if (currentBytes + lineBuf.length > maxBytesBudget) {
            reachedBudget = true
            // 如果这一行塞不完，按安全字节截断并提供续读 byteOffset
            const remainingBudget = maxBytesBudget - currentBytes
            if (remainingBudget > 64) {
              const safeBuf = lineBuf.subarray(0, remainingBudget)
              const safeText = safeBuf.toString('utf8')
              slice.push(safeText)
              nextByteOffset = (slice.length === 1 && byteOffset > 0 ? byteOffset : 0) + safeBuf.length
              returnedLinesCount++
            } else if (slice.length === 0) {
              // 单行第一段至少返回少量字符并标明续读点
              const safeBuf = lineBuf.subarray(0, Math.min(lineBuf.length, 512))
              slice.push(safeBuf.toString('utf8'))
              nextByteOffset = (byteOffset || 0) + safeBuf.length
              returnedLinesCount++
            }
            break
          }

          slice.push(line)
          currentBytes += lineBuf.length + 1 // +1 计入换行
          returnedLinesCount++
        }

        const hasMore = (offset + returnedLinesCount < lines.length) || reachedBudget

        return ok({
          ok: true,
          artifact_uri: a.artifact_uri,
          stream: chosenStream || 'default',
          total_lines: lines.length,
          offset,
          limit,
          returned_lines: slice.length,
          has_more: hasMore,
          lines: slice,
          bytes: currentBytes,
          ...(nextByteOffset !== null ? { next_byte_offset: nextByteOffset, next_offset: offset + returnedLinesCount - 1 } : {}),
          exitCode: parsed.exitCode ?? null,
          output_hash: parsed.output_hash ?? null,
        })
      } catch (e) {
        return fail('读取工件失败：' + (e?.message || String(e)))
      }
    },
  },
]

export { TOOLS }
