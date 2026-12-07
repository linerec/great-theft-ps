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

  // The invitation, and the home screen afterwards (web/invite.ts)
  'Share…': '공유…',
  'Great Theft P.S invitation': 'Great Theft P.S 초대',
  'Open this to choose your password, {name}.': '{name} 님, 이 링크를 열어 비밀번호를 정하세요.',
  'Or scan this with the phone\'s camera.': '또는 휴대폰 카메라로 이 코드를 찍으세요.',
  'Keep it on your home screen': '홈 화면에 두기',
  'In Safari, tap Share (the square with the arrow), then Add to Home Screen.': 'Safari에서 공유(화살표가 있는 네모)를 누르고 "홈 화면에 추가"를 고르세요.',
  'In Chrome, open the menu (⋮), then Add to Home screen or Install app.': 'Chrome에서 메뉴(⋮)를 열고 "홈 화면에 추가" 또는 "앱 설치"를 고르세요.',
  'In your browser\'s menu, choose Install or Add to Home screen, or keep a bookmark.': '브라우저 메뉴에서 "설치"나 "홈 화면에 추가"를 고르거나, 즐겨찾기에 넣어 두세요.',
  'The copy on the home screen may ask you to log in once more: on an iPhone it keeps its own login.': '홈 화면의 앱은 한 번 더 로그인하라고 할 수 있습니다. iPhone에서는 로그인을 따로 보관하기 때문입니다.',
  'Got it': '알겠습니다',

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
