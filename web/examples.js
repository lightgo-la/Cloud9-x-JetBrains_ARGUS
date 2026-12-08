// Example answers for a page without an AI server: written in advance from the numbers of the demo (Team Azure against Red Lynx, sample
// games, the draft and plans the demo fills in). tests/web/public_e2e.mjs compares the numbers with what the demo shows.
export const EXAMPLES = {
  game_plan: {
    en: `1. **They split the map late.** 68% of 1,100 late-game snapshots from 16 games are a 1-3-1, only 17% are grouped.
2. **They light up dragon.** 6.85 wards in the 60 seconds before a spawn (78 spawns), against an average of 4.62 in this data.
3. **Their bot laner moves mid** after 14:00 in 88% of the 16 games.
4. **They start botside and gank top first.** Botside start in 13 of 16 games, first gank top in 10 of 16, at 2:50 on average.
5. **They invade at level 1 every other game:** 8 of 16.

Line 5 is the weakest basis for a plan: be ready for the invade, but do not build on it.`,
    ko: `1. **후반에는 맵을 나눕니다.** 16경기의 후반 스냅샷 1,100개 중 68%가 1-3-1이고, 뭉친 대형은 17%뿐입니다.
2. **드래곤 시야를 많이 잡습니다.** 생성 전 60초 동안 와드 6.85개입니다(생성 78회). 이 데이터의 평균은 4.62개입니다.
3. **원딜이 미드로 옮깁니다.** 16경기 중 88%에서 14분 이후 그랬습니다.
4. **봇 쪽에서 시작해 탑을 먼저 갱킹합니다.** 봇 쪽 시작이 16경기 중 13경기, 첫 갱 탑이 10경기이고 평균 시각은 2:50입니다.
5. **두 경기에 한 번꼴로 1레벨 인베이드를 합니다.** 16경기 중 8경기입니다.

5번은 근거가 가장 약합니다. 대비는 하되 이것만 보고 플랜을 짜지는 마세요.`,
  },
  early_counter: {
    en: `**Be near top before 2:50.** Their first gank goes top in 10 of 16 games.

| Time | Expect | Our answer |
|---|---|---|
| Level 1 | An invade in 8 of 16 games | Five players cover our jungle entrances; no invade of our own |
| Until 2:30 | Botside start (13 of 16) | Start topside, clear three camps and stay on that half |
| 2:30–3:10 | First gank top, 2:50 on average | Top holds the wave on our side; our jungler waits nearby to counter-gank |
| After that | Mid or bot (2 of 16 each) | If no gank came top, ping both lanes and take the free camps |

**Lanes:** standard. They did not swap lanes in any of the 16 games.

**First dragon:** they place 6.85 wards before a spawn. Arrive with sweepers about a minute early, or trade for the top side of the map.

The times are averages of 16 games. Check the per-game table for how much they vary.`,
    ko: `**2:50 전에 탑 근처에 있어야 합니다.** 상대의 첫 갱은 16경기 중 10경기에서 탑이었습니다.

| 시간 | 예상 | 우리 대응 |
|---|---|---|
| 1레벨 | 16경기 중 8경기에서 인베이드 | 다섯 명이 정글 입구를 지키고, 먼저 인베이드하지 않기 |
| 2:30까지 | 봇 쪽 시작(16경기 중 13경기) | 탑 쪽에서 시작해 캠프 세 개를 먹고 그쪽에 머물기 |
| 2:30–3:10 | 탑 첫 갱, 평균 2:50 | 탑은 웨이브를 우리 쪽에 두고, 정글은 근처에서 역갱 대기 |
| 그 이후 | 미드 또는 봇(각각 16경기 중 2경기) | 탑 갱이 없었다면 두 라인에 알리고 빈 캠프 챙기기 |

**라인:** 기본 배치로 갑니다. 16경기 중 라인 스왑은 한 번도 없었습니다.

**첫 드래곤:** 상대는 생성 전에 와드를 6.85개 놓습니다. 1분쯤 먼저 렌즈를 들고 가거나, 탑 쪽 이득과 바꾸세요.

시각은 16경기 평균입니다. 얼마나 들쭉날쭉한지는 경기별 표에서 확인하세요.`,
  },
  win_cons: {
    en: `**We win fights around objectives, not the side lanes.**

| | Us | Them |
|---|---|---|
| Crowd control | 12 | 9 |
| Tankiness | 10 | 8 |
| Side lane | 13 | 14 |
| Early game | 16 | 17 |

1. **Force five-on-five.** Maokai and Gnar start the fight, Tristana and Aurora finish it.
2. **Use their habit.** They play a 1-3-1 in 68% of late snapshots. When Fiora is in a side lane, start dragon or baron with four and let Gnar hold her.
3. **Stay even early.** They are slightly stronger there, so trade instead of contesting everything.

**Main risk:** 70% of our damage is physical. If they stack armour, Aurora has to carry the fights, so protect her gold.

The totals are the engine's champion ratings added up. They describe the compositions; they are not a win probability.`,
    ko: `**우리는 사이드 라인이 아니라 오브젝트 앞 한타에서 이깁니다.**

| | 우리 | 상대 |
|---|---|---|
| 군중 제어 | 12 | 9 |
| 탱킹 | 10 | 8 |
| 사이드 | 13 | 14 |
| 초반 | 16 | 17 |

1. **5대5를 강요하세요.** Maokai와 Gnar가 열고, Tristana와 Aurora가 마무리합니다.
2. **상대 습관을 이용하세요.** 상대는 후반 스냅샷의 68%에서 1-3-1입니다. Fiora가 사이드에 있으면 Gnar가 막고, 네 명이 드래곤이나 바론을 시작합니다.
3. **초반은 비기면 됩니다.** 상대가 조금 더 강하니 모두 다투지 말고 맞바꾸세요.

**가장 큰 위험:** 우리 피해의 70%가 물리입니다. 상대가 방어력을 쌓으면 Aurora가 한타를 책임져야 하니 골드를 챙겨 주세요.

표의 숫자는 엔진의 챔피언 평점을 더한 값입니다. 조합의 성격을 보여 줄 뿐 승률이 아닙니다.`,
  },
  best_fit: {
    en: `**Play plan 1, “Punish their first gank”.**

- **It answers a clear habit.** Their first gank goes top in 63% of 16 games, so our jungler knows where to be.
- **It fits our draft.** Our composition has more crowd control and tankiness than theirs (22 against 17), which is what a counter-gank needs.
- **It covers level 1.** It is the only one of the three plans that defends there, and they invade in 50% of games.

**Take one thing from plan 2, “Break their split”:** stay together from 20 minutes on and start objectives while they are spread out. They split in 83% of late snapshots.

**Keep plan 3 as a fallback.** Trading for the other side of the map makes sense when they have already warded dragon.

**When to drop plan 1:** no gank top by about 3:30. Then farm on, because waiting longer costs camps.`,
    ko: `**1번 “상대 첫 갱 응징”로 가세요.**

- **뚜렷한 습관에 대한 답입니다.** 16경기 중 63%에서 첫 갱이 탑이라, 우리 정글이 어디 있어야 할지 압니다.
- **우리 드래프트에 맞습니다.** 군중 제어와 탱킹을 더하면 우리가 22, 상대가 17입니다. 역갱에 필요한 힘입니다.
- **1레벨을 대비합니다.** 세 플랜 중 1레벨에 수비하는 것은 이 플랜뿐이고, 상대는 50%의 경기에서 인베이드합니다.

**2번 “스플릿 무너뜨리기”에서 하나만 가져오세요.** 20분부터 뭉쳐 다니면서 상대가 흩어져 있을 때 오브젝트를 시작합니다. 상대는 후반 스냅샷의 83%에서 사이드를 나눕니다.

**3번은 예비로 두세요.** 상대가 드래곤 시야를 이미 잡았을 때 반대쪽 이득과 바꾸는 선택입니다.

**1번을 접을 때:** 3:30쯤까지 탑 갱이 없으면 파밍으로 돌아가세요. 더 기다리면 캠프를 놓칩니다.`,
  },
  compare: {
    en: `**Play “Punish their first gank”, but let our own first gank go top.** The three plans are practically equal as they stand, and that change is the largest improvement the model found: +3.2 points.

| Average gold from | Punish their gank | Break their split | Trade away |
|---|---|---|---|
| Level 1 | +57 | −50 | −50 |
| First ganks | +3 | +34 | +50 |
| Early objectives | +209 | +182 | +296 |
| Late game | −318 | −313 | −283 |
| **Win estimate** | 49.6% | 49.3% | 49.8% |

- **The win estimates do not decide it.** They are within half a point of each other, and differences below 1.5 points are noise.
- **“Punish” is the only plan that gains at level 1.** It gains almost nothing from ganks, because it plans none of its own. The change fixes exactly that.
- **Risk: every plan loses gold late.** Use a lead before 25 minutes instead of waiting.

This is a simplified model for comparing plans. It says nothing certain about a real match.`,
    ko: `**“상대 첫 갱 응징”로 가되, 우리 첫 갱을 탑으로 바꾸세요.** 지금 상태로는 세 플랜이 사실상 같고, 이 변경이 모델이 찾은 가장 큰 개선입니다(+3.2%p).

| 평균 골드 | 첫 갱 응징 | 스플릿 무너뜨리기 | 시야 피해 교환 |
|---|---|---|---|
| 1레벨 | +57 | −50 | −50 |
| 첫 갱 | +3 | +34 | +50 |
| 초반 오브젝트 | +209 | +182 | +296 |
| 후반 | −318 | −313 | −283 |
| **승률 추정** | 49.6% | 49.3% | 49.8% |

- **승률 추정으로는 고를 수 없습니다.** 서로 0.5%p 안에 있고, 1.5%p보다 작은 차이는 오차입니다.
- **1레벨에서 이득을 보는 것은 “상대 첫 갱 응징”뿐입니다.** 대신 우리 갱 계획이 없어 갱에서는 거의 벌지 못합니다. 위 변경이 바로 이 부분을 고칩니다.
- **위험: 모든 플랜이 후반에 골드를 잃습니다.** 앞서면 기다리지 말고 25분 전에 이득으로 바꾸세요.

플랜을 비교하려고 단순화한 모델입니다. 실제 경기 결과를 말해 주지는 않습니다.`,
  },
};
