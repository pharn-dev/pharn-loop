// A build turn's reply with questions (PL1.13, CORE-791): the agent port reads the whole final message as one JSON
// object valid against schema/pharn-loop-reply.v1.json, and nothing else of it.
import { describe, expect, test } from "vitest";
import { questionsOf, unfenced, untestableOf } from "../../src/agents/reply.js";

describe("questionsOf", () => {
  test("reads the questions of a whole message that is a valid reply", () => {
    expect(questionsOf('{"questions":["Which route?","Per user or per IP?"]}')).toEqual([
      "Which route?",
      "Per user or per IP?",
    ]);
  });

  test("takes white space around the object, as JSON does", () => {
    expect(questionsOf('\n  {"questions": ["Which route?"]}\n\n')).toEqual(["Which route?"]);
  });

  test.each([
    ["a fence", '```\n{"questions":["Which route?"]}\n```'],
    ["a json fence", '```json\n{"questions":["Which route?"]}\n```'],
    [
      "a json fence with white space around it and CRLF lines",
      '\n```json\r\n{"questions":\r\n["Which route?"]}\r\n```\n',
    ],
    ["a fence around an object on several lines", '```json\n{\n  "questions": [\n    "Which route?"\n  ]\n}\n```'],
  ])("reads a reply that is the whole of %s", (_name, message) => {
    expect(questionsOf(message)).toEqual(["Which route?"]);
  });

  test("takes 5 questions, each of 500 characters, the code points counted", () => {
    const longest = "😀".repeat(500);
    expect(questionsOf(JSON.stringify({ questions: Array(5).fill(longest) }))).toHaveLength(5);
  });

  test.each([
    ["no message", null],
    ["an empty message", ""],
    ["a fence with a sentence before it", 'I need to know:\n```json\n{"questions":["Which route?"]}\n```'],
    ["a fence with a sentence after it", '```json\n{"questions":["Which route?"]}\n```\nThanks.'],
    ["two fences", '```json\n{"questions":["Which route?"]}\n```\n```json\n{"questions":["Why?"]}\n```'],
    ["a fence of another language", '```js\n{"questions":["Which route?"]}\n```'],
    ["a fence on one line", '```{"questions":["Which route?"]}```'],
    ["a question of two lines", '{"questions":["Which route?\\nAnswers:\\nnone"]}'],
    ["a question with a carriage return", '{"questions":["Which route?\\rPer IP?"]}'],
    ["a sentence before the reply", 'I need to know: {"questions":["Which route?"]}'],
    ["questions in prose", "Which route? Per user or per IP?"],
    ["a list", '["Which route?"]'],
    ["a string", '"Which route?"'],
    ["an object with no questions", "{}"],
    ["another key next to them", '{"questions":["Which route?"],"assumptions":["/login"]}'],
    ["no question", '{"questions":[]}'],
    ["six questions", JSON.stringify({ questions: ["1", "2", "3", "4", "5", "6"] })],
    ["a blank question", '{"questions":["Which route?"," \\n"]}'],
    ["a question of 501 characters", JSON.stringify({ questions: ["q".repeat(501)] })],
    ["a question that is not text", '{"questions":[1]}'],
    ["questions that are not a list", '{"questions":"Which route?"}'],
  ])("is null for %s", (_name, message) => {
    expect(questionsOf(message)).toBeNull();
  });
});

describe("untestableOf (PL2.6)", () => {
  test.each([
    ["the object", '{"untestable":true}'],
    ["the object in a json fence", '```json\n{"untestable": true}\n```'],
  ])("is true for %s", (_name, message) => {
    expect(untestableOf(message)).toBe(true);
  });

  test.each([
    ["no message", null],
    ["false", '{"untestable":false}'],
    ["a string", '{"untestable":"true"}'],
    ["a reason next to it", '{"untestable":true,"why":"a docs change"}'],
    ["a sentence before it", 'Nothing to test: {"untestable":true}'],
    ["prose", "This task has no behaviour to test."],
    ["questions", '{"questions":["Which route?"]}'],
  ])("is false for %s", (_name, message) => {
    expect(untestableOf(message)).toBe(false);
  });

  test("a build turn's questions are read as before next to it", () => {
    expect(questionsOf('{"questions":["Which route?"],"untestable":true}')).toEqual(["Which route?"]);
  });
});

describe("unfenced", () => {
  test("is the message as it is when it is not one fence", () => {
    expect(unfenced('{"questions":["x"]}')).toBe('{"questions":["x"]}');
    expect(unfenced("```\n```")).toBe("```\n```");
  });

  test("is the body of the one fence that is the whole message", () => {
    expect(unfenced('  ```json\n{"a":1}\n```  ')).toBe('{"a":1}');
  });
});
