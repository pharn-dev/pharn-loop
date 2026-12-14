// A build turn's reply with questions (PL1.13, CORE-791): the agent port reads the whole final message as one JSON
// object valid against schema/pharn-loop-reply.v1.json, and nothing else of it.
import { describe, expect, test } from "vitest";
import { questionsOf } from "../../src/agents/reply.js";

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

  test("takes 5 questions, each of 500 characters, the code points counted", () => {
    const longest = "😀".repeat(500);
    expect(questionsOf(JSON.stringify({ questions: Array(5).fill(longest) }))).toHaveLength(5);
  });

  test.each([
    ["no message", null],
    ["an empty message", ""],
    ["a reply in a code fence", '```json\n{"questions":["Which route?"]}\n```'],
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
