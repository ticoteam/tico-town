// @vitest-environment happy-dom
import type { OrgRole, PrivateOrgActivity } from "@tico-town/kernel";
import { expect, it, vi } from "vitest";
import { readOrgActivity, renderAiTeam, renderOrgFeed } from "../orgActivity.js";

const charts = [
  ["flat-none", "No Org Chart", [["peer-1", "Peer 1"], ["peer-2", "Peer 2"], ["peer-3", "Peer 3"]]],
  ["traditional-hierarchy", "Traditional · Hierarchy", [["ceo", "CEO"], ["finance-clerk", "Finance Clerk"], ["ops-specialist", "Ops Specialist"], ["customer-rep", "Customer Rep"]]],
  ["ownership-domains", "Ownership · Domains", [["owner-cash", "Cash Owner"], ["owner-customers", "Customer Owner"], ["owner-operations", "Ops Owner"]]],
  ["ownership-pod-ceo", "Ownership · Pod+GM", [["owner-cash", "Cash Owner"], ["owner-operations", "Ops Owner"], ["general-manager", "General Manager"]]],
  ["solo-founder", "Solo Founder", [["general-manager", "General Manager"]]],
] as const;

it.each(charts)("renders %s chart and role labels as text in both org panels", (orgChart, badge, roles) => {
  const hostile = '<img src=x onerror="alert(1)">';
  const activity = roles.map<PrivateOrgActivity>(([role], index) => ({
    id: index + 1, orgChart, role: role as OrgRole, businessId: "cheyenne-cafe", businessName: hostile, model: hostile,
    day: 195, summary: hostile, handoff: hostile, toolsCalled: ["list_staff"], latencyMs: 3,
  }));
  const entries = readOrgActivity([...activity, { ...activity[0], orgChart: hostile }], 30);
  expect(entries).toEqual(activity);
  const feed = document.createElement("ul");
  const team = document.createElement("ul");
  const innerHtml = vi.spyOn(Element.prototype, "innerHTML", "set");
  try {
    renderOrgFeed(feed, entries, true);
    renderAiTeam(team, entries);
    expect(innerHtml).not.toHaveBeenCalled();
  } finally {
    innerHtml.mockRestore();
  }
  for (const panel of [feed, team]) {
    expect(panel.querySelector("img")).toBeNull();
    expect(panel.textContent).toContain(hostile);
    expect([...panel.querySelectorAll(".jv-ai-chart")].map((node) => node.textContent)).toEqual(roles.map(() => badge));
    for (const [, label] of roles) expect(panel.textContent).toContain(label);
  }
});

it("selects the business behind a turn and shows reply time without owner notes", () => {
  const feed = document.createElement("ul");
  const inspect = vi.fn();
  const entry: PrivateOrgActivity = {
    id: 1, role: "controller", businessId: "old-towns-cafe", businessName: "Old Towns Cafe",
    model: "gpt-6.2-sol", day: 333, summary: "Paid a bill", handoff: "Private details",
    toolsCalled: ["pay_bill"], latencyMs: 12345,
  };
  renderOrgFeed(feed, [entry], true, inspect);
  feed.querySelector("button")!.click();
  expect(inspect).toHaveBeenCalledWith(entry.businessId);
  expect(feed.textContent).toContain("12.3 s");
  expect(feed.textContent).not.toContain("Private details");
  expect(readOrgActivity([{ ...entry, latencyMs: -1 }], 1)).toEqual([]);
});

it("dates an older handoff separately from the most recent shift", () => {
  const team = document.createElement("ul");
  const entry: PrivateOrgActivity = {
    id: 5, role: "ops-lead", businessId: "cheyenne-cafe", businessName: "Cafe",
    model: "gpt-6.2-sol", day: 183, summary: "Checked truck", toolsCalled: [], latencyMs: 8,
  };
  renderAiTeam(team, [entry, { ...entry, id: 4, handoff: "Delivery pending", day: 181 }]);
  expect(team.querySelector(".jv-ai-heading")?.textContent).toContain("Day 184");
  expect(team.querySelector(".bz-ai-handoff")?.textContent).toContain("Ops handoff · Day 182");
  expect(team.textContent).toContain("Checked truck");
});
