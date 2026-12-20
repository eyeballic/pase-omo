import { describe, expect, it } from "vitest";
import { AGENT_PROFILE_METADATA_KEY } from "../shared/agent-profile.js";
import { profilePopoverModel } from "./profile-pill-popover.js";

const metadata = {
  [AGENT_PROFILE_METADATA_KEY]: { id: "coordinator", name: "Paseo 코디네이터", icon: "sparkles" },
};

describe("profilePopoverModel", () => {
  it("shows the profile name, provider/model and mode/thinking lines", () => {
    expect(
      profilePopoverModel({
        provider: "omo-mcp",
        model: "eyeball/deepseek-v4.1-flash",
        currentModeId: "build",
        thinkingOptionId: "max",
        metadata,
      }),
    ).toEqual({
      heading: "프로필: Paseo 코디네이터",
      details: ["omo-mcp · eyeball/deepseek-v4.1-flash", "모드: build · 추론 강도: max"],
      status: "이 세션에 프로필의 systemPrompt가 적용돼 있습니다.",
    });
  });

  it("omits missing detail lines", () => {
    expect(
      profilePopoverModel({
        provider: "omo-mcp",
        model: null,
        currentModeId: null,
        thinkingOptionId: "high",
        metadata,
      }),
    ).toEqual({
      heading: "프로필: Paseo 코디네이터",
      details: ["omo-mcp", "추론 강도: high"],
      status: "이 세션에 프로필의 systemPrompt가 적용돼 있습니다.",
    });
  });

  it("reports missing snapshot or tag information", () => {
    const missing = { heading: "프로필 정보를 찾을 수 없습니다.", details: [], status: null };
    expect(profilePopoverModel(null)).toEqual(missing);
    expect(profilePopoverModel({ provider: "omo-mcp", metadata: {} })).toEqual(missing);
    expect(profilePopoverModel({ provider: "omo-mcp", metadata: { [AGENT_PROFILE_METADATA_KEY]: { id: "x" } } })).toEqual(
      missing,
    );
  });
});
