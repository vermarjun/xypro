// Smoke test for the three things that were broken.
const BASE = "http://127.0.0.1:1455/v1"
let fail = 0
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`)
  if (!ok) fail++
}

const models = await (await fetch(`${BASE}/models`)).json()
const ids = models.data.map(m => m.id)
check("model discovery returns live slugs", ids.length > 0 && ids.some(i => i.startsWith("gpt-5.6") || i.startsWith("gpt-6")), ids.join(","))

const chat = await (await fetch(`${BASE}/chat/completions`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "gpt-5.6-luna", messages: [{ role: "user", content: "say OK" }] }),
})).json()
check("plain completion", chat?.choices?.[0]?.message?.content?.length > 0)

const tools = await (await fetch(`${BASE}/chat/completions`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "gpt-5.6-luna",
    messages: [{ role: "user", content: "What is the weather in Paris?" }],
    tools: [{ type: "function", function: { name: "get_weather", description: "Get weather for a city",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }],
  }),
})).json()
const tc = tools?.choices?.[0]?.message?.tool_calls?.[0]
check("tool call emitted", !!tc && tc.function.name === "get_weather", JSON.stringify(tc?.function))
check("finish_reason is tool_calls", tools?.choices?.[0]?.finish_reason === "tool_calls")

// Round trip: feed the result back and get a natural-language answer.
const round = await (await fetch(`${BASE}/chat/completions`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "gpt-5.6-luna",
    messages: [
      { role: "user", content: "What is the weather in Paris?" },
      { role: "assistant", content: null, tool_calls: [tc] },
      { role: "tool", tool_call_id: tc.id, content: '{"tempC":14,"sky":"rain"}' },
    ],
  }),
})).json()
const answer = round?.choices?.[0]?.message?.content ?? ""
check("tool result round trip", /14|rain/i.test(answer), answer.slice(0, 80))

process.exit(fail ? 1 : 0)
