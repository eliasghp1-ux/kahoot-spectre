// Tests for server/kahoot/keymap.js — index mapping, offset calibration, learned overrides,
// text fallback, choice clamping and survey handling. Uses node:test only.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { KeyMap } from "../server/kahoot/keymap.js";

function choice(text, index, correct = false) {
  return { index, text, correct };
}

function buildQuiz() {
  return {
    quizId: "3f9c2a70-5a1e-4c1d-9a55-0b1f6d2c9e01",
    title: "SPECTRE keymap fixture",
    questionCount: 7,
    questions: [
      {
        index: 0,
        type: "quiz",
        text: "Which planet is known as the Red Planet?",
        time: 20000,
        choices: [
          choice("Venus", 0),
          choice("Mars", 1, true),
          choice("Jupiter", 2),
          choice("Mercury", 3),
        ],
        correct: [1],
      },
      {
        index: 1,
        type: "quiz",
        text: "What is the capital city of Australia?",
        time: 20000,
        choices: [
          choice("Sydney", 0),
          choice("Melbourne", 1),
          choice("Canberra", 2, true),
          choice("Perth", 3),
        ],
        correct: [2],
      },
      {
        index: 2,
        type: "quiz",
        text: "Which of these numbers are prime?",
        time: 30000,
        choices: [
          choice("9", 0),
          choice("7", 1, true),
          choice("11", 2, true),
          choice("15", 3),
        ],
        correct: [1, 2],
      },
      {
        index: 3,
        type: "quiz",
        text: "What does HTTP status code 404 mean?",
        time: 20000,
        choices: [
          choice("Server error", 0),
          choice("Unauthorized", 1),
          choice("Redirect", 2),
          choice("Not found", 3, true),
        ],
        correct: [3],
      },
      {
        index: 4,
        type: "survey",
        text: "How would you rate your overall experience today?",
        time: 60000,
        choices: [choice("Great", 0), choice("Good", 1), choice("Okay", 2), choice("Poor", 3)],
        correct: [],
      },
      {
        index: 5,
        type: "quiz",
        text: "Which gas do plants primarily absorb from the atmosphere during daylight hours?",
        time: 20000,
        choices: [
          choice("Carbon dioxide", 0, true),
          choice("Oxygen", 1),
          choice("Nitrogen", 2),
          choice("Helium", 3),
        ],
        correct: [0],
      },
      {
        index: 6,
        type: "quiz",
        text: "2 + 2 = ?",
        time: 10000,
        choices: [choice("3", 0), choice("4", 1, true), choice("5", 2), choice("22", 3)],
        correct: [1],
      },
    ],
  };
}

describe("KeyMap constructor and getters", () => {
  it("starts empty when constructed with null or a malformed quiz", () => {
    for (const input of [null, undefined, {}, { questions: "nope" }]) {
      const keyMap = new KeyMap(input);
      assert.equal(keyMap.quiz, null);
      assert.equal(keyMap.offset, 0);
      assert.ok(keyMap.learned instanceof Map);
      assert.equal(keyMap.learned.size, 0);
      assert.deepEqual(keyMap.resolve({ questionIndex: 0, blockIndex: 0, numberOfChoices: 4 }), {
        correct: [],
        text: "",
        choices: [],
        source: "none",
        confidence: 0,
      });
    }
  });

  it("exposes the normalized quiz reference", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);
    assert.equal(keyMap.quiz, quiz);
  });
});

describe("KeyMap.resolve index mapping", () => {
  it("maps questionIndex directly to quiz.questions with confidence 0.9", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);
    const result = keyMap.resolve({ questionIndex: 2, numberOfChoices: 4 });
    assert.deepEqual(result, {
      correct: [1, 2],
      text: quiz.questions[2].text,
      choices: ["9", "7", "11", "15"],
      source: "index",
      confidence: 0.9,
    });
  });

  it("maps blockIndex through blockIndex - offset with confidence 0.75", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);
    const result = keyMap.resolve({ blockIndex: 3, numberOfChoices: 4 });
    assert.equal(result.source, "index");
    assert.equal(result.confidence, 0.75);
    assert.deepEqual(result.correct, [3]);
    assert.equal(result.text, quiz.questions[3].text);
    assert.deepEqual(result.choices, ["Server error", "Unauthorized", "Redirect", "Not found"]);
  });

  it("uses the calibrated offset for block-only lookups", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);
    keyMap.learn({ blockIndex: 1, questionIndex: 0, correctChoices: [1] });
    keyMap.learn({ blockIndex: 2, questionIndex: 1, correctChoices: [2] });
    assert.equal(keyMap.offset, 1);

    const result = keyMap.resolve({ blockIndex: 4, numberOfChoices: 4 });
    assert.equal(result.source, "index");
    assert.equal(result.confidence, 0.75);
    assert.deepEqual(result.correct, [3]);
    assert.equal(result.text, quiz.questions[3].text);
  });

  it("prefers questionIndex over the offset-mapped blockIndex", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);
    keyMap.learn({ blockIndex: 1, questionIndex: 0, correctChoices: [1] });
    keyMap.learn({ blockIndex: 2, questionIndex: 1, correctChoices: [2] });
    assert.equal(keyMap.offset, 1);

    const result = keyMap.resolve({ blockIndex: 3, questionIndex: 3, numberOfChoices: 4 });
    assert.equal(result.source, "index");
    assert.equal(result.confidence, 0.9);
    assert.deepEqual(result.correct, [3]);
    assert.equal(result.text, quiz.questions[3].text);
  });

  it("falls through to the offset mapping when questionIndex is outside the quiz", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);
    keyMap.learn({ blockIndex: 1, questionIndex: 0, correctChoices: [1] });
    keyMap.learn({ blockIndex: 2, questionIndex: 1, correctChoices: [2] });

    const result = keyMap.resolve({ blockIndex: 4, questionIndex: 99, numberOfChoices: 4 });
    assert.equal(result.source, "index");
    assert.equal(result.confidence, 0.75);
    assert.deepEqual(result.correct, [3]);
    assert.equal(result.text, quiz.questions[3].text);
  });

  it("ignores invalid questionIndex and blockIndex values", () => {
    const keyMap = new KeyMap(buildQuiz());
    for (const request of [
      { questionIndex: -1, numberOfChoices: 4 },
      { questionIndex: 1.5, numberOfChoices: 4 },
      { questionIndex: "1", numberOfChoices: 4 },
      { blockIndex: -2, numberOfChoices: 4 },
      { blockIndex: 2.5, numberOfChoices: 4 },
      { questionIndex: 99, blockIndex: 99, numberOfChoices: 4 },
      {},
      null,
    ]) {
      const result = keyMap.resolve(request);
      assert.equal(result.source, "none");
      assert.equal(result.confidence, 0);
      assert.deepEqual(result.correct, []);
    }
  });
});

describe("KeyMap.learn offset calibration", () => {
  it("calibrates immediately when no quiz is loaded", () => {
    const keyMap = new KeyMap(null);
    // blockIndex 5 - questionIndex 2 = 3; no quiz means the first mismatch calibrates at once.
    assert.deepEqual(keyMap.learn({ blockIndex: 5, questionIndex: 2, correctChoices: [1] }), {
      changed: true,
      calibrated: true,
    });
    assert.equal(keyMap.offset, 3);

    // blockIndex 6 - questionIndex 3 = 3, already the current offset.
    assert.deepEqual(keyMap.learn({ blockIndex: 6, questionIndex: 3, correctChoices: [0] }), {
      changed: true,
      calibrated: false,
    });
    assert.equal(keyMap.offset, 3);

    // blockIndex 7 - questionIndex 3 = 4, a new mismatch calibrates immediately again.
    assert.deepEqual(keyMap.learn({ blockIndex: 7, questionIndex: 3, correctChoices: [2] }), {
      changed: true,
      calibrated: true,
    });
    assert.equal(keyMap.offset, 4);
  });

  it("waits for two consistent block observations when a quiz is loaded", () => {
    const keyMap = new KeyMap(buildQuiz());

    assert.deepEqual(keyMap.learn({ blockIndex: 1, questionIndex: 0, correctChoices: [1] }), {
      changed: true,
      calibrated: false,
    });
    assert.equal(keyMap.offset, 0);

    // A repeat observation for the same block is not a second independent witness.
    assert.deepEqual(keyMap.learn({ blockIndex: 1, questionIndex: 0, correctChoices: [1] }), {
      changed: false,
      calibrated: false,
    });
    assert.equal(keyMap.offset, 0);

    assert.deepEqual(keyMap.learn({ blockIndex: 2, questionIndex: 1, correctChoices: [2] }), {
      changed: true,
      calibrated: true,
    });
    assert.equal(keyMap.offset, 1);
  });

  it("resets the pending candidate on conflicting or matching observations", () => {
    const keyMap = new KeyMap(buildQuiz());

    // Candidate 1, first observation.
    assert.equal(keyMap.learn({ blockIndex: 1, questionIndex: 0, correctChoices: [1] }).calibrated, false);
    // Candidate 0 matches the current offset, so the pending candidate 1 is stale.
    assert.equal(keyMap.learn({ blockIndex: 3, questionIndex: 3, correctChoices: [3] }).calibrated, false);
    // Candidate 1 again: fresh count of one.
    assert.equal(keyMap.learn({ blockIndex: 4, questionIndex: 3, correctChoices: [0] }).calibrated, false);
    assert.equal(keyMap.offset, 0);
    // Candidate 2 replaces the pending candidate 1.
    assert.equal(keyMap.learn({ blockIndex: 5, questionIndex: 3, correctChoices: [0] }).calibrated, false);
    assert.equal(keyMap.offset, 0);
    // Candidate 2 a second time from a different block: calibrated.
    assert.equal(keyMap.learn({ blockIndex: 6, questionIndex: 4, correctChoices: [1] }).calibrated, true);
    assert.equal(keyMap.offset, 2);
  });

  it("does not calibrate without a valid integer questionIndex", () => {
    const keyMap = new KeyMap(buildQuiz());
    assert.deepEqual(keyMap.learn({ blockIndex: 4, correctChoices: [1] }), {
      changed: true,
      calibrated: false,
    });
    assert.deepEqual(keyMap.learn({ blockIndex: 5, questionIndex: null, correctChoices: [2] }), {
      changed: true,
      calibrated: false,
    });
    assert.deepEqual(keyMap.learn({ blockIndex: 6, questionIndex: 1.5, correctChoices: [0] }), {
      changed: true,
      calibrated: false,
    });
    assert.deepEqual(keyMap.learn({ blockIndex: 4, questionIndex: -1, correctChoices: [3] }), {
      changed: true,
      calibrated: false,
    });
    assert.equal(keyMap.offset, 0);
  });

  it("ignores observations with an invalid blockIndex", () => {
    const keyMap = new KeyMap(buildQuiz());
    for (const observation of [
      { blockIndex: -1, questionIndex: 0, correctChoices: [1] },
      { blockIndex: 1.5, questionIndex: 0, correctChoices: [1] },
      { blockIndex: null, questionIndex: 0, correctChoices: [1] },
      { questionIndex: 0, correctChoices: [1] },
      null,
    ]) {
      assert.deepEqual(keyMap.learn(observation), { changed: false, calibrated: false });
    }
    assert.equal(keyMap.learned.size, 0);
    assert.equal(keyMap.offset, 0);
  });
});

describe("KeyMap.learn overrides and storage", () => {
  it("lets a learned entry override the quiz answer key", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);
    // Quiz says question 0 is [1]; the server reveals [3].
    assert.deepEqual(keyMap.learn({ blockIndex: 0, questionIndex: 0, correctChoices: [3] }), {
      changed: true,
      calibrated: false,
    });

    const result = keyMap.resolve({ blockIndex: 0, questionIndex: 0, numberOfChoices: 4 });
    assert.equal(result.source, "learned");
    assert.equal(result.confidence, 1);
    assert.deepEqual(result.correct, [3]);
    assert.equal(result.text, quiz.questions[0].text);
    assert.deepEqual(result.choices, ["Venus", "Mars", "Jupiter", "Mercury"]);
    assert.equal(keyMap.learned.size, 1);
    assert.deepEqual(keyMap.learned.get(0), [3]);
  });

  it("replaces and deduplicates entries keyed by blockIndex and stores a copy", () => {
    const keyMap = new KeyMap(buildQuiz());
    const input = [2, 0, 2, 0];
    assert.deepEqual(keyMap.learn({ blockIndex: 0, questionIndex: 0, correctChoices: input }), {
      changed: true,
      calibrated: false,
    });
    assert.equal(keyMap.learned.size, 1);
    assert.deepEqual(keyMap.learned.get(0), [0, 2]);

    input.push(9);
    assert.deepEqual(keyMap.learned.get(0), [0, 2]);

    assert.deepEqual(keyMap.learn({ blockIndex: 0, questionIndex: 0, correctChoices: [2, 0] }), {
      changed: false,
      calibrated: false,
    });
    assert.deepEqual(keyMap.learn({ blockIndex: 0, questionIndex: 0, correctChoices: [1] }), {
      changed: true,
      calibrated: false,
    });
    assert.equal(keyMap.learned.size, 1);
    assert.deepEqual(keyMap.learned.get(0), [1]);
  });

  it("resolves learned entries without a quiz and echoes the incoming text", () => {
    const keyMap = new KeyMap(null);
    assert.deepEqual(keyMap.learn({ blockIndex: 2, correctChoices: [1, 0] }), {
      changed: true,
      calibrated: false,
    });

    const result = keyMap.resolve({
      blockIndex: 2,
      questionText: "Which of these numbers are prime?",
      numberOfChoices: 4,
    });
    assert.deepEqual(result, {
      correct: [0, 1],
      text: "Which of these numbers are prime?",
      choices: [],
      source: "learned",
      confidence: 1,
    });

    // Returned arrays are copies, not the stored entry.
    result.correct.push(9);
    assert.deepEqual(keyMap.learned.get(2), [0, 1]);
  });
});

describe("KeyMap.resolve text fallback", () => {
  it("matches normalized question text with confidence 0.6", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);
    const result = keyMap.resolve({
      questionText: "  what   IS the capital\tcity  of\nAUSTRALIA?  ",
      numberOfChoices: 4,
    });
    assert.equal(result.source, "text");
    assert.equal(result.confidence, 0.6);
    assert.deepEqual(result.correct, [2]);
    assert.equal(result.text, quiz.questions[1].text);
    assert.deepEqual(result.choices, ["Sydney", "Melbourne", "Canberra", "Perth"]);
  });

  it("compares only the first 48 normalized characters", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);

    const extended = keyMap.resolve({
      questionText:
        "Which gas do plants primarily absorb from the atmosphere during daylight hours, and what else?",
      numberOfChoices: 4,
    });
    assert.equal(extended.source, "text");
    assert.equal(extended.confidence, 0.6);
    assert.deepEqual(extended.correct, [0]);
    assert.equal(extended.text, quiz.questions[5].text);

    const changedInside48 = keyMap.resolve({
      questionText: "Which gas do plants primarily absorb from the soil during daylight hours?",
      numberOfChoices: 4,
    });
    assert.equal(changedInside48.source, "none");
    assert.deepEqual(changedInside48.correct, []);
  });

  it("requires at least 12 normalized characters before attempting a text match", () => {
    const boundaryQuiz = {
      quizId: "boundary-quiz",
      title: "Boundary",
      questionCount: 2,
      questions: [
        {
          index: 0,
          type: "quiz",
          text: "Eleven char",
          time: 10000,
          choices: [choice("Yes", 0, true), choice("No", 1)],
          correct: [0],
        },
        {
          index: 1,
          type: "quiz",
          text: "Twelve chars",
          time: 10000,
          choices: [choice("Yes", 0), choice("No", 1, true)],
          correct: [1],
        },
      ],
    };
    const keyMap = new KeyMap(boundaryQuiz);

    const eleven = keyMap.resolve({ questionText: "Eleven char", numberOfChoices: 2 });
    assert.equal(eleven.source, "none");
    assert.deepEqual(eleven.correct, []);
    assert.equal(eleven.text, "Eleven char");

    const twelve = keyMap.resolve({ questionText: "TWELVE   chars", numberOfChoices: 2 });
    assert.equal(twelve.source, "text");
    assert.equal(twelve.confidence, 0.6);
    assert.deepEqual(twelve.correct, [1]);
    assert.equal(twelve.text, "Twelve chars");
  });

  it("is used when index lookups miss and fails cleanly when nothing matches", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);

    const viaText = keyMap.resolve({
      questionIndex: 42,
      blockIndex: 42,
      questionText: "Which planet is known as the Red Planet?",
      numberOfChoices: 4,
    });
    assert.equal(viaText.source, "text");
    assert.equal(viaText.confidence, 0.6);
    assert.deepEqual(viaText.correct, [1]);
    assert.equal(viaText.text, quiz.questions[0].text);

    const miss = keyMap.resolve({
      questionText: "A question that exists in no quiz on this machine?",
      numberOfChoices: 4,
    });
    assert.deepEqual(miss, {
      correct: [],
      text: "A question that exists in no quiz on this machine?",
      choices: [],
      source: "none",
      confidence: 0,
    });
  });
});

describe("KeyMap.resolve choice clamping", () => {
  it("drops quiz indices that are not below numberOfChoices", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);

    const four = keyMap.resolve({ questionIndex: 2, numberOfChoices: 4 });
    assert.deepEqual(four.correct, [1, 2]);

    const two = keyMap.resolve({ questionIndex: 2, numberOfChoices: 2 });
    assert.equal(two.source, "index");
    assert.equal(two.confidence, 0.9);
    assert.deepEqual(two.correct, [1]);

    const one = keyMap.resolve({ questionIndex: 2, numberOfChoices: 1 });
    assert.equal(one.source, "none");
    assert.equal(one.confidence, 0);
    assert.deepEqual(one.correct, []);
    assert.equal(one.text, quiz.questions[2].text);
  });

  it("filters learned entries against numberOfChoices and sanitizes input", () => {
    const keyMap = new KeyMap(buildQuiz());
    assert.deepEqual(
      keyMap.learn({ blockIndex: 3, questionIndex: 3, correctChoices: [5, -2, 1.5, 3, 3, 1] }),
      { changed: true, calibrated: false },
    );
    assert.deepEqual(keyMap.learned.get(3), [1, 3, 5]);

    const four = keyMap.resolve({ blockIndex: 3, numberOfChoices: 4 });
    assert.equal(four.source, "learned");
    assert.equal(four.confidence, 1);
    assert.deepEqual(four.correct, [1, 3]);

    const six = keyMap.resolve({ blockIndex: 3, numberOfChoices: 6 });
    assert.deepEqual(six.correct, [1, 3, 5]);

    const one = keyMap.resolve({ blockIndex: 3, numberOfChoices: 1 });
    assert.equal(one.source, "none");
    assert.equal(one.confidence, 0);
    assert.deepEqual(one.correct, []);
  });

  it("falls back to the default of four choices when numberOfChoices is invalid", () => {
    const keyMap = new KeyMap(buildQuiz());
    for (const numberOfChoices of [undefined, null, -3, 2.5, "4"]) {
      const result = keyMap.resolve({ questionIndex: 2, numberOfChoices });
      assert.equal(result.source, "index");
      assert.deepEqual(result.correct, [1, 2]);
    }
  });
});

describe("KeyMap survey questions", () => {
  it("returns none for a survey resolved by index even though text and choices exist", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);
    const result = keyMap.resolve({ questionIndex: 4, blockIndex: 4, numberOfChoices: 4 });
    assert.equal(result.source, "none");
    assert.equal(result.confidence, 0);
    assert.deepEqual(result.correct, []);
    assert.equal(result.text, quiz.questions[4].text);
    assert.deepEqual(result.choices, ["Great", "Good", "Okay", "Poor"]);
  });

  it("returns none for a survey matched by text", () => {
    const quiz = buildQuiz();
    const keyMap = new KeyMap(quiz);
    const result = keyMap.resolve({
      questionText: "How would you rate your overall experience today?",
      numberOfChoices: 4,
    });
    assert.equal(result.source, "none");
    assert.equal(result.confidence, 0);
    assert.deepEqual(result.correct, []);
    assert.equal(result.text, quiz.questions[4].text);
    assert.deepEqual(result.choices, ["Great", "Good", "Okay", "Poor"]);
  });

  it("returns none when the survey answer is learned as an empty set", () => {
    const keyMap = new KeyMap(buildQuiz());
    assert.deepEqual(keyMap.learn({ blockIndex: 4, questionIndex: 4, correctChoices: [] }), {
      changed: true,
      calibrated: false,
    });
    assert.deepEqual(keyMap.learned.get(4), []);

    const result = keyMap.resolve({ blockIndex: 4, numberOfChoices: 4 });
    assert.equal(result.source, "none");
    assert.equal(result.confidence, 0);
    assert.deepEqual(result.correct, []);
  });
});
