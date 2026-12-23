// 运行时本地化文案目录（默认 zh-CN，支持 en）；新增文案时保持中英键集合同步。
export const I18N_UI = {
  "zh-CN": {
    "cards": {
      "display_hint": "工具回执含 cindy_ui_card 时，必须在最终回复中原样展示该 cindy-ui 代码块（保留全部按钮与 send 指令），不得改写成纯文字、省略或改动按钮；按钮由宿主原生发送，不要代点。",
      "mode_label": { "pro": "专业模式", "guide": "小白模式" },
      "quick": {
        "fill_task": "请补齐当前 Carlos 任务卡：补全 scope、acceptance 与 verify.cmd，保持原目标与已填内容不变。",
        "status": "请查看当前 Carlos 任务卡状态和证据，按当前状态继续。",
        "switch_guide": "开启小白模式",
        "switch_pro": "切回专业模式"
      },
      "task": {
        "title_pending": "任务卡待补齐",
        "title_ready": "任务卡已登记",
        "goal": "**目标**：{goal}",
        "unknown_goal": "（未填写）",
        "scope": "**范围**：{count} 个文件{new_files}",
        "new_files_suffix": "（另授权新建 {count} 个）",
        "acceptance": "**验收**：{count} 项",
        "pending": "**待补项**：{fields}",
        "ready": "**状态**：字段已齐全，可继续领取与派发",
        "tier": "**风险档位**：{tier}",
        "next_step": "**提醒**：{step}",
        "mode": "**当前模式**：{mode}"
      },
      "activation": {
        "title": "Carlos 已自动激活",
        "registered": "已自动登记占位卡「{goal}」。",
        "default_goal": "工程开发任务",
        "pending": "**待补项**：{fields}",
        "pending_fallback": "请查看当前状态",
        "mode": "**当前模式**：{mode}",
        "note": "补齐后按任务卡范围继续；不会覆盖已有证据或重复验证。"
      },
      "mode": {
        "guide_body": "小白模式会用通俗说明与修复指令；门禁、证据与真实验证要求不变。",
        "pro_body": "专业模式会使用规范工程术语与治理建议；门禁、证据与真实验证要求不变。",
        "switched": "已切换到{mode}",
        "current": "当前模式：{mode}"
      },
      "buttons": {
        "fill_task": "🧩 补齐任务卡",
        "status": "📋 查看门禁状态",
        "switch_guide": "🌱 开启小白模式",
        "switch_pro": "🛠️ 切回专业模式"
      }
    },
    "gate": {
      "advisory": {
        "no_git": "当前目录不是 Git 仓库：越界判定与验证指纹都以仓库根为基准，请先 git init && git add -A && git commit（或改用 kind:\"doc\" 文档卡），否则 flow_check_scope / flow_verdict 会以「Git 工作区检查异常」拒绝。",
        "verify_missing": "这张卡没有 verify.cmd：后续 carlos_verify(action:\"run\") 会直接拒绝，PASS 也无法成立；请重新提交任务卡并带上 verify: { cmd: \"<可执行的验证命令>\" }（例如 npm test / node test.js）。"
      }
    },
    "infra": { "activate": { "done": "Carlos 已启用" } },
    "facade": { "dispatch_note": "任务卡与认领已生效，请修复派发条件后重试 dispatch，无需重新提交任务卡" },
    "experience": {
      "candidate_id_required": "experience {op} 需要提供 candidate_id",
      "note_required": "experience {op} 需要提供 note（处理依据/理由）",
      "cwd_mismatch": "cwd 与宿主工作目录不一致，拒绝访问其他项目的经验候选",
      "list_failed": "读取项目经验候选失败：{reason}",
      "confirm_failed": "核实项目经验失败：{reason}",
      "reject_failed": "驳回项目经验候选失败：{reason}",
      "delete_failed": "删除项目经验失败：{reason}"
    }
  },
  "en": {
    "cards": {
      "display_hint": "When a tool result contains cindy_ui_card, paste that cindy-ui code block verbatim into your final reply (keep every button and send command; do not paraphrase, omit, or change buttons). Buttons are sent by the host natively; never click on the user's behalf.",
      "mode_label": { "pro": "Professional mode", "guide": "Beginner mode" },
      "quick": {
        "fill_task": "Please complete the current Carlos task card: fill in scope, acceptance and verify.cmd while keeping the current goal and existing fields.",
        "status": "Please check the current Carlos task card status and evidence, then continue.",
        "switch_guide": "Enable beginner mode",
        "switch_pro": "Switch back to professional mode"
      },
      "task": {
        "title_pending": "Task card needs completion",
        "title_ready": "Task card registered",
        "goal": "**Goal**: {goal}",
        "unknown_goal": "(not provided)",
        "scope": "**Scope**: {count} file(s){new_files}",
        "new_files_suffix": " (+{count} newly authorized)",
        "acceptance": "**Acceptance**: {count} item(s)",
        "pending": "**Pending fields**: {fields}",
        "ready": "**Status**: fields complete; ready to claim and dispatch",
        "tier": "**Risk tier**: {tier}",
        "next_step": "**Note**: {step}",
        "mode": "**Current mode**: {mode}"
      },
      "activation": {
        "title": "Carlos auto-activated",
        "registered": "Registered a placeholder card for \"{goal}\".",
        "default_goal": "coding task",
        "pending": "**Pending fields**: {fields}",
        "pending_fallback": "check current status",
        "mode": "**Current mode**: {mode}",
        "note": "Continue within the card scope after filling pending fields; existing evidence will not be overwritten or re-verified."
      },
      "mode": {
        "guide_body": "Beginner mode uses plain-language explanations and fix instructions; gate, evidence and real-verification requirements stay unchanged.",
        "pro_body": "Professional mode uses engineering terminology and governance advice; gate, evidence and real-verification requirements stay unchanged.",
        "switched": "Switched to {mode}",
        "current": "Current mode: {mode}"
      },
      "buttons": {
        "fill_task": "🧩 Complete task card",
        "status": "📋 View gate status",
        "switch_guide": "🌱 Enable beginner mode",
        "switch_pro": "🛠️ Switch to professional mode"
      }
    },
    "gate": {
      "advisory": {
        "no_git": "This directory is not a Git repository: scope enforcement and verification fingerprints are based on the repository root. Run git init && git add -A && git commit first (or use a kind:\"doc\" document card), otherwise flow_check_scope / flow_verdict will reject with a Git workspace check error.",
        "verify_missing": "This card has no verify.cmd: carlos_verify(action:\"run\") will reject and PASS cannot be recorded. Resubmit the task card with verify: { cmd: \"<executable verification command>\" } (for example npm test / node test.js)."
      }
    },
    "infra": { "activate": { "done": "Carlos enabled" } },
    "facade": { "dispatch_note": "The task card and claim are active; fix the dispatch prerequisites and retry dispatch without resubmitting the card." },
    "experience": {
      "candidate_id_required": "experience {op} requires candidate_id",
      "note_required": "experience {op} requires note (basis/reason)",
      "cwd_mismatch": "cwd differs from the host working directory; refusing to access another project's experience candidates",
      "list_failed": "Failed to list project experience candidates: {reason}",
      "confirm_failed": "Failed to confirm project experience: {reason}",
      "reject_failed": "Failed to reject project experience candidate: {reason}",
      "delete_failed": "Failed to delete project experience: {reason}"
    }
  }
}
