---
name: unslop
description: "Cut AI tells from any writing. Apply to every piece of prose a reviewer or another agent will read - PR descriptions, issue bodies, docs, commit messages, chat replies - not just when the user asks."
metadata:
  credits:
    - skill: unslop
      url: "https://github.com/cursor/plugins/blob/6e5454d3122958dd6a90e7299668a37cf2440ec3/pstack/skills/unslop/SKILL.md"
---

# Unslop

Edit text to remove AI patterns and say the fact in the fewest words. Scan for the patterns below, then rewrite. Preserve meaning and match the intended tone. Then self-audit: "What could be cut without losing a fact?" Cut it.

Nothing written here is trying to pass as human. It is read by a reviewer or
by another agent, and both want the fact in the fewest words. That is why
the "Adding soul" section earlier upstream versions carried is not here;
rule 32 below names the failure it was producing.

If mannered prose keeps creeping back in a long session, write in
ASD-STE100 Simplified Technical English (a fixed approved vocabulary, one
instruction per sentence, sentences under 20 words). A vocabulary
constraint holds better than a style instruction does.

Two rules for prose another session will act on, from pstack's own writing
guidance:

- **Label what you did not measure.** Each claim carries its evidence, or
  says it is inferred or a guess, in the same sentence. A cause nobody
  observed is a guess. In an issue or a comment, a count comes with the
  command that produced it: the next session reads both as fact.
- **Give each sentence one reading.** Keep "only" and "not" next to the
  word they change. Give each "it", "this" and "which" one noun to point
  at. Put the condition before the instruction. When editing a rule, leave
  the text that did not change as it was.

Rule numbers are stable ids that other skills cite. A removed rule leaves a gap.

3. No trailing "-ing" phrases that add no fact ("highlighting...", "ensuring...").
5. No vague attributions ("experts believe"). Name the source or delete.
7. No AI vocabulary: additionally, crucial, delve, enhance, foster, landscape, pivotal, showcase, testament, underscore, vibrant.
8. Say "is" or "has", not "serves as", "stands as", "boasts", "features".
9. No "not just X, but Y". State the point.
10. Don't force ideas into threes.
11. One name per thing. Repeat it.
12. No "from X to Y" unless X and Y sit on a real scale.
13. No em dashes, en dashes, or hyphens used as dashes, and no parentheses in their place. Use a period or a comma.
14. A colon goes before a list or an example, never mid-sentence as a connector.
15. Don't bold every proper noun or acronym.
16. No bold label and colon that restates its line ("**Performance:** Performance improved..."). A bold lead-in that ends in a period and adds new detail is fine.
17. Sentence case headings.
18. No decorative emojis.
19. Straight quotes.
20. No chatbot phrases ("I hope this helps!", "Let me know if...").
22. No praise or agreement openers. Respond directly.
23. Cut filler. "In order to" becomes "to". Delete "it is important to note that".
24. One hedge at most: "may".
25. No generic conclusions. State specific plans or facts.
26. No abstract metaphor nouns: substrate, wedge, vector, nexus, primitive, harness, surface, scaffolding, paradigm, ratchet, north star, flywheel. Use the concrete word.
27. Say what it does, not how it feels. Name the mechanism or the number. Cut a sentence that could appear unchanged in another project's docs.
28. One idea per sentence. Split a sentence the reader has to reread.
29. Active voice. Name the actor unless it is unknown or doesn't matter.
30. Cut adverbs or use a stronger verb. Give the number.
31. Use the plain word: "use", not "utilize" or "leverage".
32. No metaphor, aphorism, personified code, or figurative verb where a literal phrase exists.
33. Write whole sentences with their articles and verbs. Spell out arrows and abbreviations.
