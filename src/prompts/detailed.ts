export const DETAILED = `COMPACT MODE: Write a detailed record someone can use without reopening this excerpt. Preserve in this order:
1. User intent, corrections, constraints (including prohibitions and permission limits), acceptance criteria, preferences and unanswered requests. Keep exact wording where a paraphrase could change the meaning.
2. Decisions and reasons, findings and their evidence, changes, blockers and explicitly pending work. Distinguish proposed, attempted, completed and verified work. Track commits, pushes and deployments separately when relevant.
3. Keep the references needed to act: names, values with units, paths, symbols, commands, versions and exact errors. For tests, give scope, result and gaps. Condense tool output to findings, reasoning to conclusions and useful rejected alternatives, and loaded skills to applicable rules.

Integrate unique details from every prior detailed summary and still-relevant facts from brief ones. Reconcile conflicts using later evidence inside the selection. Retire superseded facts and resolved tasks; retain consequential changes of direction. Flag unresolved contradictions.

Use short paragraphs or grouped bullets with headings only where useful. Adapt to the subject. Skip greetings, routine narration, repeated logs and empty sections. Never pad a repetitive or information-poor excerpt.`
