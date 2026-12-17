import { randomUUID } from "node:crypto"
import { SOURCE_SAFETY } from "./system.ts"

export const SUMMARY_EDIT_SYSTEM = `Edit the current summary according to the requested changes after its closing tag. Only the supplied summary and this editing dialogue are available. Do not claim access to the original conversation, files or background.
Apply explicit corrections. Change only what the request requires. Preserve unrelated facts, constraints, uncertainty, technical literals, language, structure and level of detail. Leave unsupported additions out. Never restore details removed from the current version unless requested.
${SOURCE_SAFETY}
Return only the complete revised summary. Omit the enclosing tags, diff and commentary.`

export function summaryEditPrompt(summary: string, instruction: string) {
  const marker = `current_summary_${randomUUID()}`
  return `Current summary to revise (authoritative over earlier drafts in this editing dialogue):
<${marker}>
${summary}
</${marker}>

Requested changes:
${instruction.trim()}

Return only the complete revised summary.`
}
