// SPDX-License-Identifier: AGPL-3.0-only
//
// Korean for the sentences of one part of the program (see index.ts): the English sentence as the key.
//
// Setting the server up and running it for a family: the owner's finer controls of play time (web/account-ui.ts), the
// invitation with its QR code, and the owner's view of the server (status, backups, the install check).

export const KO_FAMILY: Record<string, string> = {
  // A member asks for more time; the owner answers
  'Ask for more time': '시간 더 달라고 하기',
  'Asked for more time': '시간을 더 달라고 했습니다',
  'Asked. The owner sees it in the list of users.': '요청했습니다. 주인이 사용자 목록에서 봅니다.',
  'Could not ask for more time.': '시간 요청을 보내지 못했습니다.',
  '{minutes} more min for today.': '오늘 {minutes}분이 더 생겼습니다.',
  'Your request for more time was answered.': '시간 요청에 답이 왔습니다.',
  'You can start playing {from} to {to}': '{from}부터 {to} 사이에 플레이를 시작할 수 있습니다',
  'Requests for more time: {count}': '시간 요청: {count}건',
  '{name} asks for more time ({time})': '{name} 님이 시간을 더 달라고 합니다 ({time})',
  '{name}: {minutes} more min for today.': '{name}: 오늘 {minutes}분 더.',
  'Could not give more time.': '시간을 더 주지 못했습니다.',
  '+15 min': '+15분',
  '+30 min': '+30분',
  '+{minutes} min today': '오늘 +{minutes}분',
  'Dismiss': '넘기기',

  // Weekend minutes and hours to play
  'Weekend and hours': '주말·시간대',
  'Weekend and hours (set)': '주말·시간대 (설정됨)',
  'Weekend time for {name} (minutes)': '{name} 님의 주말 시간 (분)',
  'Same as weekdays': '평일과 같음',
  '{name} can start playing from': '{name} 님이 플레이를 시작할 수 있는 시작 시각',
  '{name} can start playing until': '{name} 님이 플레이를 시작할 수 있는 마지막 시각',
  'Sat and Sun': '토·일',
  'Can start playing': '시작 가능 시간',
  'Empty: the same minutes every day, and any time of day. A game that is running is not stopped when the hours end.': '비워 두면 매일 같은 시간, 하루 중 언제든입니다. 시간대가 끝나도 이미 하고 있는 게임은 멈추지 않습니다.',
};
