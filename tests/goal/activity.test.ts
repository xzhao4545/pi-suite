import { test } from "node:test";
import assert from "node:assert/strict";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { host, complete, goalView } from "../support/host.ts";

test("user work, changing read-only evidence and arranged waits reset automatic inactivity samples", { timeout: 15000 }, async () => {
  const h = await host({ tools: ["evidence"], extend: pi => {
    pi.registerTool({ name: "evidence", label: "Evidence", description: "Read research evidence", parameters: Type.Object({ query: Type.String() }),
      execute: async (_id, args) => ({ content: [{ type: "text", text: `Evidence for ${args.query}` }], details: undefined, terminate: args.query !== "natural-user" }) });
  } });
  try {
    const arranged = (context: Parameters<typeof complete>[0]) => fauxAssistantMessage(fauxToolCall("goal_wait", {
      goalId: goalView(context).goalId, reason: "Arranged research event",
    }));
    h.faux.setResponses([arranged]);
    await h.session.prompt("/goal Research independent sources"); await h.idle();
    // Six identical provider/tool turns in a user-driven run are not six automatic rounds.
    const waiting = h.goal();
    h.faux.setResponses([...Array.from({ length: 6 }, () => fauxAssistantMessage(fauxToolCall("evidence", { query: "natural-user" }))),
      context => { assert.equal(goalView(context).access, 'none'); return fauxAssistantMessage('Reviewed'); }]);
    await h.session.prompt("Review this source in the current research phase"); await h.idle();
    assert.deepEqual(h.goal(), waiting);
    h.faux.setResponses([
      ...Array.from({ length: 6 }, (_, i) => fauxAssistantMessage(fauxToolCall("evidence", { query: `source-${i}` }))), arranged,
    ]);
    await h.session.prompt("/goal resume"); await h.idle();
    assert.equal(h.goal()?.waiting, "jobs"); assert.equal(h.goal()?.reason, undefined);
    h.faux.setResponses([fauxAssistantMessage("Reasoning A"), fauxAssistantMessage("Reasoning B"), fauxAssistantMessage("Reasoning C"), fauxAssistantMessage("Reasoning D"), complete]);
    await h.session.prompt("/goal resume"); await h.idle();
    assert.equal(h.goal()?.status, "completed"); assert.equal(h.goal()?.reason, undefined);
  } finally { await h.dispose(); }
});
