// Example answers for a page without an AI server: written in advance from the numbers of the demo (Team Azure against Red Lynx, sample
// games, the draft and plans the demo fills in). tests/web/public_e2e.mjs compares the numbers with what the demo shows.
/** The first game the demo drafts: the answers are about it. */
export const DEMO_PICKS = { blue: "Gnar, Sylas, Irelia, Ziggs, Poppy", red: "Zaahen, Aurora, Camille, Gragas, Lucian" };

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
| Until 2:30 | Botside start (13 of 16), clearing upwards | Start botside as well: the clear ends at the top, where they are going |
| 2:30–3:10 | First gank top, 2:50 on average | Top holds the wave on our side; our jungler waits nearby to counter-gank |
| After that | Mid or bot (2 of 16 each) | If no gank came top, ping both lanes and take the free camps |

**Lanes:** standard. They did not swap lanes in any of the 16 games.

**First dragon:** they place 6.85 wards before a spawn. Arrive with sweepers about a minute early, or trade for the top side of the map.

The times are averages of 16 games. Check the per-game table for how much they vary.`,
    ko: `**2:50 전에 탑 근처에 있어야 합니다.** 상대의 첫 갱은 16경기 중 10경기에서 탑이었습니다.

| 시간 | 예상 | 우리 대응 |
|---|---|---|
| 1레벨 | 16경기 중 8경기에서 인베이드 | 다섯 명이 정글 입구를 지키고, 먼저 인베이드하지 않기 |
| 2:30까지 | 봇 쪽에서 시작(16경기 중 13경기)해 위로 올라옴 | 우리도 봇 쪽에서 시작: 정글을 다 돌면 상대가 가는 탑에 도착 |
| 2:30–3:10 | 탑 첫 갱, 평균 2:50 | 탑은 웨이브를 우리 쪽에 두고, 정글은 근처에서 역갱 대기 |
| 그 이후 | 미드 또는 봇(각각 16경기 중 2경기) | 탑 갱이 없었다면 두 라인에 알리고 빈 캠프 챙기기 |

**라인:** 기본 배치로 갑니다. 16경기 중 라인 스왑은 한 번도 없었습니다.

**첫 드래곤:** 상대는 생성 전에 와드를 6.85개 놓습니다. 1분쯤 먼저 렌즈를 들고 가거나, 탑 쪽 이득과 바꾸세요.

시각은 16경기 평균입니다. 얼마나 들쭉날쭉한지는 경기별 표에서 확인하세요.`,
  },
  win_cons: {
    en: `**Our edge is the fight around objectives. In the side lanes we only have to hold.**

| | Us | Them |
|---|---|---|
| Crowd control | 14 | 11 |
| Tankiness | 9 | 7 |
| Side lane | 13 | 15 |
| Early game | 15 | 17 |

1. **Force five-on-five.** Gnar and Poppy start the fight, Irelia and Sylas follow, Ziggs adds damage from behind.
2. **Use their habit.** They play a 1-3-1 in 68% of late snapshots. When Camille is in a side lane, start dragon or baron while Gnar keeps her busy.
3. **Take the waves away.** Ziggs clears fast, so we can be at the objective first.

**Main risk:** they are stronger early. Trade objectives in the first 15 minutes instead of contesting everything.

Our damage is mixed (57% physical), so they cannot stack one defence.

The totals are the engine's champion ratings added up. They describe the compositions; they are not a win probability.`,
    ko: `**우리 강점은 오브젝트 앞 한타입니다. 사이드 라인은 버티기만 하면 됩니다.**

| | 우리 | 상대 |
|---|---|---|
| 군중 제어 | 14 | 11 |
| 탱킹 | 9 | 7 |
| 사이드 | 13 | 15 |
| 초반 | 15 | 17 |

1. **5대5를 강요하세요.** Gnar와 Poppy가 열고, Irelia와 Sylas가 따라붙고, Ziggs가 뒤에서 피해를 더합니다.
2. **상대 습관을 이용하세요.** 상대는 후반 스냅샷의 68%에서 1-3-1입니다. Camille이 사이드에 있으면 Gnar가 붙잡아 두는 동안 드래곤이나 바론을 시작합니다.
3. **웨이브를 먼저 지우세요.** Ziggs가 라인을 빨리 밀어 오브젝트에 먼저 도착할 수 있습니다.

**가장 큰 위험:** 초반은 상대가 더 강합니다. 첫 15분은 오브젝트를 모두 다투지 말고 맞바꾸세요.

우리 피해는 물리 57%로 섞여 있어, 상대가 한 가지 방어만 올려서는 막을 수 없습니다.

표의 숫자는 엔진의 챔피언 평점을 더한 값입니다. 조합의 성격을 보여 줄 뿐 승률이 아닙니다.`,
  },
  best_fit: {
    en: `**Play plan 1, “Punish their first gank”.**

- **It answers a clear habit.** Their first gank goes top in 63% of 16 games, so our jungler knows where to be. If they do not come, we gank top ourselves.
- **It fits our draft.** Our composition has more crowd control and tankiness than theirs (23 against 18), which is what a counter-gank needs.

**Talk about the late game first.** Plan 1 ends in a 1-3-1, because the model finds it 1.9 points better for our champions than grouping. If your players would rather fight together, take the late game of plan 2, “Break their split”: they split in 83% of late snapshots, so a grouped team can catch them short of players.

**Keep plan 3 as a fallback.** Trading for the other side of the map makes sense when they have already warded dragon.

**When to drop plan 1:** no gank top by about 3:30. Then farm on, because waiting longer costs camps.`,
    ko: `**1번 “상대 첫 갱 응징”으로 가세요.**

- **뚜렷한 습관에 대한 답입니다.** 16경기 중 63%에서 첫 갱이 탑이라, 우리 정글이 어디 있어야 할지 압니다. 오지 않으면 우리가 탑을 갱킹합니다.
- **우리 드래프트에 맞습니다.** 군중 제어와 탱킹을 더하면 우리가 23, 상대가 18입니다. 역갱에 필요한 힘입니다.

**후반 운영은 먼저 상의하세요.** 1번은 후반에 1-3-1로 갑니다. 우리 챔피언에게는 뭉치는 것보다 1.9%p 낫다고 모델이 보기 때문입니다. 선수들이 함께 싸우는 편을 좋아한다면 2번 “스플릿 무너뜨리기”의 후반을 쓰세요. 상대는 후반 스냅샷의 83%에서 사이드를 나누므로, 뭉친 팀은 인원이 비는 순간을 노릴 수 있습니다.

**3번은 예비로 두세요.** 상대가 드래곤 시야를 이미 잡았을 때 반대쪽 이득과 바꾸는 선택입니다.

**1번을 접을 때:** 3:30쯤까지 탑 갱이 없으면 파밍으로 돌아가세요. 더 기다리면 캠프를 놓칩니다.`,
  },
  compare: {
    en: `**Play “Punish their first gank”.** In the model it wins 53.4% against 48.0% for a default plan.

| Average gold from | Punish their gank | Break their split | Trade away |
|---|---|---|---|
| Level 1 | +51 | +51 | +51 |
| First ganks | +109 | +55 | +71 |
| Early objectives | +203 | +204 | +299 |
| Late game | +184 | −33 | +271 |
| **Win estimate** | 53.4% | 52.4% | 53.9% |

- **The win estimates do not decide it.** The three plans are within about 1.5 points, which is noise. All of them beat the default plan.
- **“Punish” answers the clearest habit.** It gains most from the first ganks, because our jungler arrives where theirs usually goes.
- **“Trade away” earns more from objectives** and is just as good if your team likes to swap sides of the map.
- **“Break their split” falls behind late.** It stays grouped, and the model prefers a 1-3-1 for our champions.
- **Worth a try:** put dragon first in “Punish their first gank”. The model adds 2.1 points for it.

**Risk:** the plan leans on one habit. If Red Lynx ganks elsewhere, our jungler has waited on the wrong side.

This is a simplified model for comparing plans. It says nothing certain about a real match.`,
    ko: `**“상대 첫 갱 응징”으로 가세요.** 모델에서 승률 추정이 53.4%로, 기본 플랜(48.0%)보다 높습니다.

| 평균 골드 | 첫 갱 응징 | 스플릿 무너뜨리기 | 시야 피해 교환 |
|---|---|---|---|
| 1레벨 | +51 | +51 | +51 |
| 첫 갱 | +109 | +55 | +71 |
| 초반 오브젝트 | +203 | +204 | +299 |
| 후반 | +184 | −33 | +271 |
| **승률 추정** | 53.4% | 52.4% | 53.9% |

- **승률 추정으로는 고를 수 없습니다.** 세 플랜의 차이는 1.5%p 정도로 오차 수준입니다. 셋 다 기본 플랜보다는 낫습니다.
- **“상대 첫 갱 응징”은 가장 뚜렷한 습관에 대한 답입니다.** 상대 정글이 주로 가는 곳에 우리 정글이 도착하므로 첫 갱에서 가장 많이 법니다.
- **“상대 시야를 피해 교환”은 오브젝트에서 더 법니다.** 맵 반대편과 바꾸는 운영이 익숙한 팀이라면 똑같이 좋습니다.
- **“스플릿 무너뜨리기”는 후반에 뒤처집니다.** 계속 뭉쳐 다니는 플랜인데, 모델은 우리 챔피언에게 1-3-1이 더 낫다고 봅니다.
- **시험해 볼 것:** “상대 첫 갱 응징”에서 드래곤을 우선하면 모델에서 2.1%p가 더 오릅니다.

**위험:** 습관 하나에 기대는 플랜입니다. Red Lynx가 다른 곳을 갱킹하면 우리 정글은 엉뚱한 쪽에서 기다린 셈이 됩니다.

플랜을 비교하려고 단순화한 모델입니다. 실제 경기 결과를 말해 주지는 않습니다.`,
  },
};
