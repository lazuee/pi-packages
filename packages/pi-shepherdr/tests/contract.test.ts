import { describe, expect, test } from "bun:test";

import {
  isBlockingAgentsCall,
  parseAgentsRequest,
  shouldBlockAgentSpawn,
} from "../src/agents-contract.js";

describe("request parsing", () => {
  test("an absent request or an empty object is discovery", () => {
    expect(parseAgentsRequest(undefined)).toEqual({});
    expect(parseAgentsRequest({})).toEqual({});
  });

  test("a bare help string is refused; help is no longer an action", () => {
    expect(() => parseAgentsRequest("  help ")).toThrow("valid JSON");
    expect(() => parseAgentsRequest({ action: "help" })).toThrow(
      "Unknown agents action"
    );
  });

  test("a JSON object string parses", () => {
    expect(parseAgentsRequest('{"action":"find","query":"x"}')).toEqual({
      action: "find",
      query: "x",
    });
  });

  test("an empty string and broken JSON are refused", () => {
    expect(() => parseAgentsRequest("   ")).toThrow("must be");
    expect(() => parseAgentsRequest("{")).toThrow("valid JSON");
  });

  test("an array, a number and an unknown action are refused", () => {
    for (const value of [[], 3, { action: "nope" }] as const)
      expect(() => parseAgentsRequest(value)).toThrow();
  });

  test("commands alone is command discovery", () => {
    expect(parseAgentsRequest({ commands: true })).toEqual({ commands: true });
  });

  test("commands outside an action-less request are refused", () => {
    expect(() =>
      parseAgentsRequest({ action: "list", commands: true })
    ).toThrow("Unknown list args: commands");
  });
});

describe("action fields", () => {
  test("send refuses blocking; wait is the send control", () => {
    expect(() =>
      parseAgentsRequest({
        action: "send",
        target: "p",
        message: "m",
        blocking: true,
      })
    ).toThrow("Unknown send args: blocking");
  });

  test("an unknown field is named", () => {
    expect(() =>
      parseAgentsRequest({ action: "find", query: "x", lines: 2 })
    ).toThrow("Unknown find args: lines");
  });

  test("sharing needs an operation and a scope", () => {
    expect(() =>
      parseAgentsRequest({
        action: "sharing",
        target: "p",
        operation: "attach",
      })
    ).toThrow("sharing requires operation");
    expect(
      parseAgentsRequest({
        action: "sharing",
        target: "p",
        operation: "detach",
        scope: "context",
      })
    ).toMatchObject({
      action: "sharing",
      operation: "detach",
      scope: "context",
    });
  });

  test("watch requires enabled", () => {
    expect(() => parseAgentsRequest({ action: "watch", target: "p" })).toThrow(
      "watch requires enabled"
    );
  });

  test("reply needs extension, id and a message", () => {
    expect(() =>
      parseAgentsRequest({
        action: "reply",
        target: "p",
        id: "i",
        message: "m",
      })
    ).toThrow("extension is required for reply");
    expect(() =>
      parseAgentsRequest({
        action: "reply",
        target: "p",
        extension: "e",
        id: "i",
        message: "m",
      })
    ).not.toThrow();
  });

  test("a read source outside the list is refused", () => {
    expect(() =>
      parseAgentsRequest({ action: "read", target: "p", source: "all" })
    ).toThrow("read source must be one of");
  });

  test("spawn reports the missing launch field", () => {
    expect(() => parseAgentsRequest({ action: "spawn" })).toThrow(
      "agent_type is required for spawn"
    );
  });
});

describe("blocking classification", () => {
  test("only a send with wait waits", () => {
    expect(
      isBlockingAgentsCall({
        action: "send",
        target: "p",
        task: "t",
        wait: true,
      })
    ).toBe(true);
    expect(
      isBlockingAgentsCall({ action: "send", target: "p", message: "m" })
    ).toBe(false);
  });

  test("an unparseable request is not a wait", () => {
    expect(isBlockingAgentsCall({ action: "nope" })).toBe(false);
  });

  test("profile policy overrides the call, and the call covers a missing policy", () => {
    expect(shouldBlockAgentSpawn(true, false)).toBe(true);
    expect(shouldBlockAgentSpawn(false, true)).toBe(false);
    expect(shouldBlockAgentSpawn(undefined, true)).toBe(true);
    expect(shouldBlockAgentSpawn(undefined, undefined)).toBe(false);
  });
});
