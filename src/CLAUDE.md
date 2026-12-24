# src/ — React SPA (Dashboard)

Mobile-first PWA dashboard for monitoring and controlling the auto-trading system.

## Rules

- **NEVER import from `lib/` (server code).** All data flows through `/api/*` endpoints.
- All pages are lazy-loaded (`React.lazy`) for code-splitting — except `Login.tsx`, eagerly imported
  (it is the logged-out critical path).
- `VersionBadge.tsx`는 번들·서버 버전을 **따로** 표기한다(푸터). 하나만 보여주면 "새 서버 + 옛 번들"을
  구분할 수 없어 목적이 죽는다.
- TanStack Query for all server state. 10s refetch interval, 5s staleTime.
- **색은 역할로 부른다**(`index.css`의 `@theme`): `page` 바탕 · `card` 상자 · `fill` / `fill-strong` / `fill-press` 버튼 · `line` / `line-strong` 줄 · `ink` 글자. `bg-[#141414]`처럼 값을 직접 적지 않는다 —
  라이트와 다크 두 벌이고, 회색과 빨강 · 초록 등 Tailwind의 이름도 모드마다 값이 다르다(숫자가 작을수록 진한 글자). `text-white`는 빨강 · 파랑 버튼 위에서만 쓴다. 기본은 라이트, 바꾸는 곳은
  더보기 메뉴(넓은 화면은 위쪽 메뉴)이고 이 기기에 남는다(`lib/theme.ts`; 첫 그림 전에 `index.html`이 정한다). 차트처럼 직접 칠하는 것과 그 색으로 적는 글자는 `usePalette()`에서 가져온다.
  글자는 `text-2xs`(12px)보다 작게 쓰지 않는다(메뉴의 알림 숫자 제외).
- Mobile-first: `min-h-dvh`, safe area padding, 44px touch targets.
- Watchlist max 50 items (`MAX_WATCHLIST_SIZE` in `api/config.ts`, mirrored in `src/mocks/handlers.ts`).
- Trading mode and risk settings require explicit "저장" button (not auto-save).
- **화면의 문구**: 사용자가 당연히 기대할 수 있는 것(누르면 무엇이 되는지, 버튼이 하는 일, 그다음에 저절로 일어나는 일)은 적지 않는다. 남기는 것은 막힌 이유와
  돈이 걸린 예외(봇의 손절도 멈춘다, 거절될 수 있다, 30일 유효)뿐이고 한 문장이다. 짧게, 증권 앱에서 쓰는 말로. 줄표와 가운뎃점은 화면에 쓰지 않는다. 서버가 준 사유의 영문 코드는
  `reasonText`가 말로 바꾸고, 서버가 문장으로 준 사정(일부 체결, 확인 필요)은 화면이 다른 말로 덮지 않는다.
- **정보의 구분**(`components/Panel.tsx`): 덩어리마다 작은 회색 제목과 상자(`Panel`)로 나누고 상자 사이로 바탕을 보인다. 제목 없이 카드만 필요하면 `CARD`. 짧은 값 여럿은 이름을 값 위에
  적은 한 줄(`Facts`)로 놓는다 — 문장이나 "이름 값 이름 값"으로 잇지 않는다. 봇이 언제 파는지(`botExitFacts`: 마감 때 매도 · 손절 · 보유 기한; 시각은 서버의 `decidesAt` · `sellBy`)는 매매 · 포지션 · 상태 화면이 같은 모양으로 적는다.
- **때는 시각으로 적는다**: "당일", "장이 열리면", "며칠째"는 밤에 보면 언제인지 알 수 없다. 장이 언제 열리고 닫히는지는 `Quote.opensAt` · `closesAt`, 하루 안의 일은 시각만(`clockText`), 그보다 멀면 날짜까지(`shortDateTime`). 증권사가 끝을 정하는 지정가만 "당일 유효"다.
- **내 몫**(`myShare`): 봇과 섞인 종목의 증권사 평단은 두 몫의 평균이다. 손익, 손절 · 익절의 %, 차트의 평단은 서버가 따로 센 `manualAvgPrice`를 쓰고, 셀 수 없으면 "봇 포함 평단"이라고 적는다.
- Positions page (`/positions`): 모든 계좌의 주식을 **봇이 산 것과 직접 산 것으로 나눠** 보여준다. 봇의 것은 언제 파는지와 청산 버튼, 직접 산 것은 매매 화면과 같은 보유 목록(`MyOrders.tsx`의
  `Holdings`; 섞인 종목은 봇 몫을 뺀 수량)이다. 줄을 누르면 그 계좌에서 그 종목이 열린다. 한 계좌의 보유를 못 읽었으면 몇 종목인지 적지 않는다. 손절이 없는 종목은 줄과 제목에 그렇게 적고, 자동매매가 꺼져 있으면 봇의 매도 조건 대신 손절도 멈췄다고 적는다.
- Trade page (`/trade`, `pages/Trade.tsx`): 위는 고른 종목(탭 넷 — 차트 · 주문 · 분석 · 뉴스), 아래는 내 주문(대기 · 보유 · 내역).
    - 계좌 · 종목 · 탭 · 시간축은 주소(`?account=&symbol=&view=&tf=`)에 둔다 — 새로고침해도 보던 자리다. 주소가 비어 있으면 마지막에 본 종목과
      계좌를 연다(`lib/trade.ts`의 `trade:recent` · `trade:account`, 이 기기의 localStorage). 검색칸을 누르면 최근 본 종목이 나오고, 그 아래 단추로 보유 종목 사이를 오간다.
      계좌를 한 번 읽은 뒤에는 다시 읽기가 실패해도 화면을 지우지 않는다(적던 주문과 취소 버튼이 남아야 한다).
    - **머리의 가격은 지금 거래되는 가격이다**: 정규장 밖이면 그 장(데이장 · 프리장 · 애프터장)의 가격이 크게 보이고 정규장의 등락은 그 옆에 작게 적는다(`Quote.extended`). 머리와 탭은 내려 읽는 동안 위에 붙어 있다(`--top`): 분석을 읽다가 차트를 보고 와도 읽던 자리다(`places` — 탭마다 스크롤 위치를 기억하고, 종목이 바뀌면 잊는다). 끝난 정규장의 종가 · 시가 · 고가 · 저가 · 거래량은 차트 탭의 차트 아래에만 둔다(`DayFacts`). 손익, 지정가 기본값,
      호가창의 가운데, 분석의 현재가가 모두 이 값이다. 정규장만 보는 차트의 오늘 봉에만 정규장 가격을 넣는다(`regularPrice`). 15초 넘게 새 시세가 없으면 흐리게 하고 묵은 시세라고 적는다(`QuoteWarning` — 주문 창이 머리를 덮으므로 창 안에도 놓는다).
    - **위쪽은 짧게**: 계좌(이름 · 이 종목의 수량 · 현금)와 검색이 한 줄, 보유 종목이 한 줄, 머리와 탭, 내 보유다. 폰에서 차트와 주문칸이 바로 보여야 한다. 여기에 줄을 더하면 그만큼 밀려 내려간다.
    - 시세는 5초마다 갱신한다. 차트 · 분석 · 뉴스 탭 아래에는 매도 / 매수 버튼이 붙어 있고, 누르면 주문 창이 그쪽으로 뜬다. 걸어 둔 것이 있으면 그 사이에 `대기 N`이 서고, 누르면 목록이 창으로 뜬다 — 아래 목록은 긴 분석 밑에 있어 내려갔다 돌아오면 읽던 자리를 잃는다.
      주문 탭과 주문 창에서는 같은 자리에 주문 버튼과 그 결과가 붙는다(`sticky`) — 호가창이 길어도 버튼이 화면 밖으로 밀리지 않는다. 아래에 붙는 것의 자리는 `--dock`(`index.css`: 폰은 하단 메뉴 위, 넓은 화면과 창 안은 맨 아래)이다.
    - **창**(`components/Sheet.tsx`, `<dialog>`; 높이는 내용이 정한다 — 안쪽에 `flex-1`을 쓰면 아이폰에서 접힌다): 차트나 분석을 보다가 내는 주문, 손절, 익절은 탭을 옮기지 않고 보던 화면 위에 창으로 뜬다. 닫으면 보던 자리 그대로다. **주문과 손절 · 익절 창은 뒤 화면을 막지 않는다**(`beside`: `show()`, 높이는 화면의 68%까지):
      띄운 채로 탭을 오가며 차트와 분석을 읽고, 거기서 고른 가격이 그 창에 들어간다(가격만 바뀌고 고른 방식 · 기간 · 수량은 남는다; 반대쪽을 고르거나 앞의 것을 보내는 중이면 새 주문이다 — `startOrder`). 그래서 바깥을 눌러 닫지 않는다(닫기, Esc). 창이 누른 줄이나 차트를 가리면 뒤 화면을 그만큼 올리고(`reveal`; 차트는 `data-spot`), 덮은 만큼 페이지 끝을 늘린다(`--sheet`).
      이 창에는 호가창이 없고 칸이 두 줄로 붙어 있다(`OrderPanel`의 `book={false}`). 호가를 보려고 주문 탭으로 옮기면 적던 것이 따라간다(`docked`). 뒤를 덮는 창은 대기 목록뿐이다. 무엇이 떠 있는지는 `Trade.tsx`의
      `popup` 하나다(주문 · 손절과 익절 · 대기 목록) — 종목이나 계좌가 바뀌면 닫는다(고른 가격은 그 종목의 것이다). 적은 것은 부모가 들고 있다(`written`의 `OrderForm` — 방향 · 방식 · 가격 · 조건 · 기간 · 수량): 같은 주문칸(`Opened.id`)이 다시 그려지면 적던 그대로고(창에서 주문 탭으로, 차트를 보고 돌아왔을 때), 같은 계좌 · 종목 · 방향의 새 창이면 수량만 남는다. 주문이 나갔거나 답을 못 받았으면 지운다 — 다시 연 창은 새 주문이라 남아 있으면 두 번 산다. 늦게 온 거절은 그사이 새로 적은 것을 덮지 않는다.
      주문칸의 방향은 그 칸이 알려 온 것만 믿고, 고른 가격은 방향까지 같이 넣는다 — 매도 칸에 매수 가격만 들어가면 반대로 나간다. 주문이 나가면 창을 닫고 결과를 위에 잠깐 띄운다(`Toast.tsx`; 대기로 걸렸으면 거기서 목록을 연다). 답이 오기 전에 창을 닫았으면 실패도 알린다(빨간 알림은 직접 닫을 때까지 남는다). 늦게 온 답은 그사이 연 다른 창을 닫지 않고(`Opened.id`), 앞 주문의 답을 기다리는 동안 연 창은 그렇다고 말한다(`mutationKey`). **거절되거나 답을 못
      받았으면 닫지 않는다**(거절이면 적은 수량도 그대로다). 다 팔렸으면 손절 · 익절 창을 닫고, 보유를 못 읽은 동안은 닫지 않고 그렇다고 말한다. 자판이 올라오면 그 위로 올린다(`visualViewport` — iOS는 화면 높이를 줄여 주지 않는다).
    - **두 번 누르기**(`lib/useConfirm.ts`): 돈이 움직이는 버튼은 같은 버튼을 두 번 눌러야 나간다. 방금 나타난 버튼(0.6초)과 너무 빠른 두 번째 누름(0.4초)은 받지 않고, 5초가 지나거나 내용이
      바뀌면 풀린다. 주문 · 예약 · 손절과 익절 · 승인 · 전체 취소 · 자동매매 끄기가 이것을 쓴다(포지션 청산은 확인 상자). 시험에서는 `src/test-utils/human-user.ts`로 누른다.
    - **넓은 화면**(`lib/useWide.ts`, 64rem부터): 왼쪽에 차트 · 분석 · 뉴스, 오른쪽에 내 보유 · 주문칸(손절, 익절을 고르면 그 칸이 앞에 온다) · 내 주문이 늘 있다. 주문 탭, 창, 아래의 매수 / 매도 버튼이 없다.
    - **결말을 모르는 요청**(`isUnknown`: 답을 받지 못했거나, 서버도 증권사의 답을 못 받았다고 한 5xx — 주문이 실려 있다): 실패했다고 하지 않는다 — 나갔을 수 있으니 목록을 보라고 한다. 주문과 예약은 같은 내용이면 요청 번호를 그대로 두어 다시 눌러도 한 번만 나간다(`lib/once.ts`; 같은지는 **사람이 적은 것**으로 본다 — 현재가 대비 %의 가격은 시세를 따라 바뀐다).
      연결이 없으면 바로 실패한다(`lib/query-client.ts`의 `networkMode: 'always'`): 쥐고 있다가 연결이 돌아온 순간 내면, 그사이 고친 화면의 값이 확인 없이 나간다. 결과 문장은 **누른 순간의 내용**으로 적는다(`Pressed`) — 보내는 사이 시세나 목록이 바뀌어도 확인한 것과 같은 말이어야 한다.
    - **내 보유**(`components/MyPosition.tsx`): 고른 계좌가 그 종목을 들고 있으면 종목 머리 아래에, 어느 탭에서나 보인다: 내 몫의 수량 · 평단 · 손익을 한 줄로, 걸어 둔
      손절 · 익절(내 주식보다 적게 걸려 있으면 수량을 적고 노란색, 7일 안에 끝나면 언제까지인지), 봇이 언제 파는지. 손절 · 익절 줄을 누르면 창이 떠서 걸어 둔 것을 고치거나 취소하고(`MyOrders.tsx`의 `Waiting`) 새로 건다(`StopTargetForm.tsx`: 평단 대비 %, 분석이 낸 가격, 현재가 대비 %, 직접 적은 가격).
      적고 있는 값(`ExitDraft`)은 `Trade.tsx`가 들고 있다 — 차트나 분석에서 고른 가격도 이 창에 들어온다. 예약을 아직 못 읽었으면 "없음"이라고 하지 않고, 걸 수도 없다.
    - **손절 · 익절을 거는 규칙**(`lib/trade.ts`의 `planExit` · `partnerGroup`): 걸어 둔 것과 합쳐 보유보다 많아지면 하나 더 걸지 않고 **걸어 둔 것을 옮긴다**(하나 더 걸면
      옮긴 줄 알았던 먼저 가격에서 팔린다). 그래서 창을 열면 걸어 둔 가격이 칸에 채워져 있고(`withPlaced`), 바꾼 쪽만 고친다 — 빈칸과 손대지 않은 칸은 그쪽을 그대로 둔다는 뜻이고, 걸어 둔 것의 수량과 취소는 위 목록에서 한다(절반만 익절하려고 수량을 줄였는데 걸어 둔 손절까지 절반이 되면 남은 주식에 손절이 없다). 어느 것을 옮길지 정할 수 없으면 비워 두고, 보유를 넘으면 막고 이유를 말한다. 같은 수량의 손절과 익절은 따로 걸어도 한 짝(`groupId`)이 된다. 묶음은 늘 둘까지다 —
      이미 짝이 있는 것과는 묶지 않는다(셋이 한 묶음이면 하나가 나갈 때 남은 주식의 손절까지 취소된다). 이 칸에서 옮긴 예약은 새로 건 것처럼 30일이 된다.
    - **고른 가격에서 주문으로**: 차트에서 누르거나 길게 눌러 끌다 뗀 가격(팝오버), 분석 탭의 가격표(`components/PriceLadder.tsx`), 주문 탭과 손절 · 익절칸의 가격 버튼(`LevelChips`)이
      모두 `Trade.tsx`의 `pickPrice` 한곳으로 온다. 매수 · 매도는 그 가격으로 채운 주문 창이, 손절 · 익절은 손절 · 익절 창이 보던 화면 위에 뜬다. 가격표는 그 가격이 나온 까닭을 둘째 줄에 온전히 적는다 — 살지 팔지를 정하는 것이 그 까닭이다. **현재가보다 높은 매수와 낮은 매도는 지정가가 아니라 예약으로
      시작한다**(`orderStart`) — 지정가로 내면 기다리지 않고 바로 체결된다. 고른 것만으로 주문이 나가는 길은 없다(두 번 눌러야 나간다). 저항 줄에서는 뚫으면 사는 예약도 건다. 분석이 낸 매매 가격은 `AI 진입` · `AI 손절` · `AI 목표`라고 적는다 — 그냥 "손절"이면 걸려 있는 줄 안다.
    - **주문 탭**(`components/OrderPanel.tsx`): 맨 위에 분석이 낸 가격(매수는 지지 · 진입, 매도는 저항 · 목표), 왼쪽 호가창(`OrderBook.tsx`, 2초마다, 위아래 5단계; 받은 단계가 모자라면 나머지는 잔량 없는 가격으로 채운다; 지금 가격과 1% 넘게 떨어져 있으면 앞 장의 호가일 수 있다고 적는다), 오른쪽 주문칸(지정가 ·
      시장가 · 예약). 호가를 누르면 그 가격의 지정가가 된다(가격 예약을 쓰는 중이면 조건 가격이 된다). 살 때는 팔 가격 참고(`exitHints`: 분석이 낸 가격을 가까운 것부터 둘씩, 몇 %인지; 1% 안쪽은 뺀다), 팔 때는 평단에서 얼마를 버는지 적는다. 현재가를 넘어선 지정가는 `바로 체결`이라고 적는다(`fillsNow`). 시장가로 사서 바로 체결됐으면 결과 옆에
      `손절, 익절 걸기`가 나온다. 버튼 위에 어느 계좌에서 무엇을 얼마에 언제까지 내는지 적고, 결과도 그 자리에
      적는다. 정규장이 아니면 적은 가격의 예약이나 `장 시작에 시장가`로 한 번에 바꾼다. 방식을 바꿔도 고르거나 적은 가격은 따라간다(`changeKind`; 지정가로는 바로 체결될 예약 가격은 두고 간다).
      나눠 걸기는 회차마다 한 줄(가격, 수량)이고 줄마다 직접 고칠 수 있다(`splitRows` · `readSplits`; 고친 뒤 첫 가격 · 마지막 가격 · 횟수 · 수량을 바꾸면 다시 고르게 나눈다). 유효 기간은 매수 예약이 당일, 매도 예약이 30일로 시작한다. 시세를 못 읽으면 시장가와 예약이 잠기고, 장이 닫혀 있으면 지정가로
      시작한다. 지정가 칸은 현재가로 한 번만 채운다(시세를 따라 움직이면 누르는 순간의 가격이 본 가격과 다르다). 팔 수 있는 수량은 봇 몫과
      대기 중인 매도를 뺀 것이다. 살 수 있는 금액에는 매수 예약이 묶은 현금(`reservedCash`)도 넣는다 — 직접 내는 주문이 먼저라 서버가 그 예약을 거두고 낸다. 예약의 조건은 `readReservation`(`lib/trade.ts`)이 읽는다 — 걸자마자 나갈 조건은 받지 않는다.
    - **내 주문**(`components/MyOrders.tsx`): 대기는 살아 있는 주문과 예약을 함께 보여주고(예약이 증권사에 걸어 둔 주문은 그 예약 한 줄로만 — `withoutReserved`), 취소는 한 번, 정정 · 수정은 그 자리에서 열어 고친다(가격을 10% 넘게 바꾸거나, 수량을 늘리거나, 지정가를 체결되는 쪽으로 1% 넘게 옮기면 한 번 더 묻는다). 매도 예약은 `손절` · `익절`이라고 적고, **예약마다 지금 어디에 있는지** 적는다(`whereText` — "메리츠에 주문됨", "23:31에 메리츠로 주문", "감시 중, 메리츠 앱에는 없음"). 걸기 전에도 같은 것을 말한다(`routeText`): 증권사 앱에 없는 손절을 있는 줄 알면 안 된다. 서버가 못 건 까닭(`note`)은 그대로 적는다. 증권사가 받지 않아 앱이 지켜보는 익절은 시장가라고 적는다(그렇게 나간다). 아래 목록과 창은 같은 `OpenOrders`다: 읽는 중이거나 못 읽었으면 그렇게 말한다.
      **증권사 앱에서 낸 주문**(`useOutsideOrders` → `/api/open-orders`)도 같은 목록에 "메리츠 앱에서 주문"이라고 적어 함께 놓는다: 취소와 가격 정정만 된다(`priceOnly`). 메리츠의 예약주문은 언제 나가는지 적고(`brokerReservationText`) 버튼이 없다. `대기 N`, 차트의 점선, 팔 수 있는 수량, 전체 취소(포함한다고 말한다)와
      상태 화면의 건수에도 들어간다. 못 읽은 증권사는 이름을 대고, 그동안 상태 화면은 몇 건인지 말하지 않는다.
      방금 나타난 취소(0.6초)는 받지 않는다 — 목록을 연 버튼을 두 번 두드린 손가락이 누른다. 취소한 수량은 서버가 말한 대로 적고(일부 체결됐으면 거둔 만큼), 고치는 사이 다 체결돼 예약이 끝났으면 수정했다고 하지 않는다(`endedText`).
      취소한 뒤 1초는 다른 취소를 받지 않는다(아래 줄이 올라온다). 줄을 누르면 그 줄의 계좌에서 그 종목이 열린다. 대기 주문이
      있으면 4초마다 읽는다. 보유에는 종목마다 걸어 둔 손절 · 익절을 적는다. 내역은 끝난 주문과, 주문으로 이어지지 않은 예약(만료 · 취소 · 실패)이다. 목록을 못 읽었으면 "없습니다"라고 하지 않는다.
    - **차트**(`components/PriceChart.tsx`, lightweight-charts — siglens와 같은 라이브러리·구성): 캔들 + 거래량 + 5·20·60·120·200 이동평균 + 시간축 고르기
      (5분 · 15분 · 30분 · 1시간 · 4시간 · 일 · 주; 분봉은 KST 시각 축이고 실시간 가격을 마지막 봉에 넣지 않는다) + 작도(캔들 패턴 표식, AI 분석의
      패턴·추세선 선분과 지지·저항·진입·손절·목표 가격선, AI 분석이 없으면 siglens-core의 기본 지지 / 저항; 묶음(서버가 주는 `layer`)마다 따로 끄고 켠다) +
      평단과 걸어 둔 주문의 점선(작도를 꺼도 남는다) + 아래 창의 RSI · MACD(하나씩 접고 편다, 이 기기에 기억한다 — `trade:panes`).
      선 이름(범례)은 이동평균 한 줄과 점선으로 그은 가격으로 나누고, 견본은 글자(━ ┄)가 아니라 막대로 그린다(아이폰에서 점선 글자는 실처럼 가늘다). 켜고 끄는 버튼은 켜면 칠하고 끄면 테두리만 남긴다.
      지표 창은 처음에 다 만들어 두고 `setVisible`로 숨긴다: 켤 때마다 만들면 보던 확대 · 위치가 흔들린다. 창을 펴면 차트가 그만큼 길어진다. 마지막 봉이 오늘(ET) 봉이면 실시간 가격을 따라간다. 차트는 종목 · 시간축마다 한 번만 만들고
      갱신은 데이터만 바꾼다(보던 확대·위치 유지). 폰에서는 지지와 저항의 이름표를 가까운 것 하나씩만 붙이고 내 선 바로 옆(1%)의 것은 빼며, 같은 봉의 표식은 하나로 합친다. 내 선(평단 · 대기 주문)은 글자색 하나다. 세로 터치는 페이지 스크롤로 넘긴다. 확대는 두 손가락 · 휠 · 차트 아래 버튼(위에 겹쳐 두면 가격을 고르려던 손가락이 닿는다), 십자선은 봉의 종가에 달라붙지 않고
      손가락을 따라간다(고른 가격이 그 값이다). 차트를 못 읽어도 주문은 막지 않는다. 데이터는 `lib/useChart.ts` 하나로 읽는다(매매 화면 · 차트 · 분석이 같은 캐시).
    - **분석 · 뉴스**(`components/SymbolInsight.tsx`): AI 분석(앞의 세 줄, 펼치면 전문 · 시장 대비 등락 · 패턴 · 캔들 · 전략 해석), 지지와 저항(바로 주문하는 칸이라 긴 것보다 먼저다), 기본 분석(AI 없이, siglens-core),
      최근 신호, 봇의 매수 조건(일봉에서만). **기본 분석은 말이 먼저고 숫자가 뒤다**(`lib/readings.ts`: 강세 / 약세, 과매수 / 과매도, 매집 중 / 분산 중, 유입 중 / 유출 중) — 상태는 모두 서버의
      siglens-core가 정해 `flows`로 보내고, 화면은 이름만 붙인다(기준값을 새로 만들지 않는다). 재는 것끼리 묶어(이동평균 · 추세 · 모멘텀 · 수급) 줄마다 며칠째인지, 앞 상태는 무엇이 며칠이었는지, 최근 60봉의 색 띠를 적는다.
      **정규장만 ON / OFF**(`regularOnly`, 이 기기의 `trade:regular-only`)는 차트와 분석이 같이 쓰고 두 탭 모두 시간축 옆에 있다(`ReadingBar`). 반대쪽으로 받아 둔 AI 분석이 있으면 그렇다고 적는다: 끄면 `/api/chart?extended=1`로 시간외까지 본 것을 읽고, 분석 받기도 그렇게 돌린다. 지지와 저항은 분석이 낸 가격, 내 평단, 걸어 둔 주문을 현재가와 함께
      가격순으로 놓는다. 뉴스 탭(`components/SymbolNews.tsx`)은 종목 / 시장을 고르고, 최근 등락과 뉴스(`/api/moves`), AI 뉴스 요약, 머리기사
      링크를 보여준다. 등락의 날짜는 미국 날짜이고 뉴스의 시각은 한국 시간이다. `분석 받기`는 서버에 분석을 시작시키고 3초마다 끝났는지 물어, 끝나면 차트를
      다시 읽는다. 버튼이 뜰 때도 한 번 물어 돌고 있으면 이어서 기다리고, 기다리다 화면을 떠나면 결과를 묵은 것으로 적어 둔다 — 돌아왔을 때 그사이 끝난
      분석이 바로 보인다. 30분 안에 받은 분석이 있으면 버튼이 `새로 받기`로 바뀌어 한 번 더 누르면 재분석한다.
- 홈 화면 앱은 화면 끝까지 그려진다(`index.html`의 `viewport-fit=cover`와 `black-translucent`): 위아래 여백은 `env(safe-area-inset-*)`로 비우고, 상태바 자리는 `index.css`의
  `body::before`가 어두운 색으로 덮는다(시계 글자는 늘 흰색이라 라이트에서도 어둡다). 화면 위에 붙는 것은 `top-(--top)`(폰은 상태바 아래, 넓은 화면은 위쪽 메뉴 아래), 아래에 붙는 것은 `--dock`(하단 메뉴 높이 + `env(safe-area-inset-bottom)`)이다.
- 화면 확대는 꺼 둔다: `index.html` viewport의 `maximum-scale=1, user-scalable=no`와 `index.css`의 `html { touch-action: pan-x pan-y }`(iOS Safari는 viewport 쪽을 무시해서 CSS가 실제로 막는다). 차트의 핀치 확대는 lightweight-charts가 직접 처리하므로 그대로 된다.
- 입력칸 글자는 터치 기기에서 16px 이상이다(`index.css`의 `(max-width: 640px), (pointer: coarse)` 규칙) — iOS Safari가 16px 미만 입력칸에 포커스하면 화면을 확대한다. 입력칸에 더 작은 글자 크기를 강제하지 말 것(`!important` 금지).
- Settings page: 봇 예산(`components/BotBudgets.tsx`)은 계좌마다 한 칸이다. **빈칸(제한 없음)과 0(새로 사지 않음)의 뜻이 정반대**라 `type="number"`를 쓰지 않는다 — 그 칸은 "3,000"처럼 읽지 못하는 글자를
  빈칸으로 돌려준다. 비우면 `null`을 보낸다. 칸에는 저장한 금액이 아니라 손익을 더한 지금 예산이 있다(적는 금액이 곧 지금부터의 예산이다). **값이 달라진 계좌만 저장한다** — 저장하면 손익을 처음부터
  다시 세므로, 고쳤다가 되돌린 계좌를 함께 보내면 잃은 돈이 되살아난다(손익으로 0이 된 칸에 적은 0만 예외다: 저장해야 봇이 다시 벌어도 사지 않는다). 상태가 말하는 손익은 그것이 지금 저장된 행의 것일 때만(`botBudget.since` = 행의 `updatedAt`) 쓴다. 칸 아래에는 봇이 무엇만 사는지 적는데,
  예산 전체가 아니라 서버의 현금 구간처럼 **남은 돈**(예산 − 산 원가, 계좌의 달러까지)으로 본다.
- Status page: 맨 위에 내 계좌(`components/MyAccounts.tsx`: 계좌마다 현금 + 모든 주식, 대기와 예약, 지난 24시간에 무엇이 얼마에 나가고 실패하고 만료됐는지(`recentEvents`)), 그 아래가 봇: portfolio overview, position targets table
  (매수가 · 현재가 · 마감 때 매도 · 손절 · 보유 기한), watchlist ON/OFF color badges, skipped trade alerts. `오늘의 판단`은 끝난 계좌의 판단을 모두 더하고, 아직인 계좌가 있으면 그렇게 적는다.

## React Query Pattern

Always destructure `queryKey` inside `queryFn` to avoid stale closures:

```typescript
useQuery({
    queryKey: ['trades', filter] as const,
    queryFn: async ({ queryKey: [, qFilter], signal }) => {
        return api.getTrades(qFilter, signal);
    },
});
```

Never reference external variables inside queryFn — always derive from queryKey.

## MSW Mock Mode

`yarn dev:mock` sets `VITE_API_MOCK=true`, which activates MSW in `src/mocks/browser.ts`.
The handlers in `src/mocks/handlers.ts` provide full in-memory state for all dashboard features:
- Status, positions, trades (including skipped), pending orders, analysis results
- Config CRUD (all types: config, watchlist, analysis, notification)
- Position close, order approve/reject
- Ticker search passes through to real API

## New UI Features (Audit)

- **Auto mode confirmation dialog**: Browser `confirm()` prompt when switching trading mode to `auto`, preventing accidental activation of live trading
- **Trade-based PnL display**: Status page shows realized PnL based on trade calculations (not net cash flow)

## Design

- Minimal, light by default with a dark option, no unnecessary chrome
- Green for profit/buy, red for loss/sell
- Cards with subtle borders, clean typography
- Accessible: semantic HTML, aria-labels, focus-visible, combobox pattern for search

## Testing

Pages tested with @testing-library/react + userEvent. Mock API at module level.
Test loading states, data display, empty states, error states, and user interactions.
