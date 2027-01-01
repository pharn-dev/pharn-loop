// Replies from a local model for the real agent measurements.
export function claudeEvents(model, command, id = "1") {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const message = { id: `msg_${id}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage };
  const [content_block, delta, stop_reason] =
    command === null
      ? [{ type: "text", text: "" }, { type: "text_delta", text: "done" }, "end_turn"]
      : [
          { type: "tool_use", id: `toolu_${id}`, name: typeof command === "string" ? "Bash" : command.name, input: {} },
          {
            type: "input_json_delta",
            partial_json: JSON.stringify(typeof command === "string" ? { command } : command.input),
          },
          "tool_use",
        ];
  return [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
}

export function codexEvents(command) {
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "exec_command" };
  const item =
    command === null
      ? { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "done" }] }
      : { ...call, arguments: JSON.stringify({ cmd: command }) };
  const input = { input_tokens: 1, input_tokens_details: null };
  const usage = { ...input, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
  return [
    { type: "response.created", response: { id: "r1" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "r1", usage } },
  ];
}
