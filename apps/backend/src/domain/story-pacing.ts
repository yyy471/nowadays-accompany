/** 玩家连续接管时驻留，第一次交还控制权时仍尊重刚才的兴趣。 */
export function storyPacing(
  previous: { dwell: number; handback: number },
  pace: "linger" | "balanced" | "brisk",
  playerActed: boolean,
) {
  const threshold = { linger: 1, balanced: 2, brisk: 4 }[pace];
  const dwell = playerActed ? previous.dwell + 1 : 0;
  return {
    stay: playerActed ? dwell >= threshold : previous.handback > 0,
    dwell,
    handback: Number(dwell >= threshold),
  };
}

export const storyStayDirection = "驻留当前场景，认真接住眼前的话和动作，切勿催促、硬塞意外或擅自离开。玩家明确要求离开时立即跟随。";
