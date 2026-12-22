/**
 * 로펌의 "집단소송 원고 모집" 광고인가. 영문 원제목에만 쓴다.
 *
 * FMP 뉴스에 이런 보도자료가 하루에도 수십 건 섞여, 여덟 줄짜리 머리기사 목록과 열 건만 읽는 AI 뉴스 분석을 채운다.
 * siglens의 같은 이름 함수를 옮겼다. 두 조건이 함께 맞아야 광고다: 로펌 이름만 보면 증권사 리서치가, 소송 용어만 보면
 * 정상 사건 보도("Boeing settles shareholder class action")가 걸린다.
 */
export const isLawFirmSolicitation = (title: string): boolean =>
    (KNOWN_FIRM.test(title) && LITIGATION.test(title)) ||
    (TO_INVESTORS.test(title) && FIRM_PITCH.test(title)) ||
    LEAD_LAWSUIT.test(title);

const KNOWN_FIRM =
    /\b(ROSEN|POMERANTZ|LEVI\s*&\s*KORSINSKY|BRAGAR\s+EAGEL|FARUQI\s*&\s*FARUQI|BRONSTEIN,?\s+GEWIRTZ|GLANCY\s+PRONGAY|KESSLER\s+TOPAZ|ROBBINS\s+(GELLER|LLP)|SCHALL\s+LAW|GROSS\s+LAW|PORTNOY\s+LAW|KIRBY\s+MCINERNEY|BERNSTEIN\s+LIEBHARD|JOHNSON\s+FISTEL|BLOCK\s*&\s*LEVITON|HOLZER\s*&\s*HOLZER|FRANK\s+R\.?\s+CRUZ|HOWARD\s+G\.?\s+SMITH|KAHN\s+SWICK)\b/i;
const LITIGATION =
    /\b(class\s+action|lead\s+plaintiff|secure\s+counsel|investor\s+counsel|law\s+firm|securities\s+(fraud|litigation))\b/i;
const TO_INVESTORS =
    /\b(encourages|reminds|urges|alerts|notifies|invites)\b.{0,120}\b(investors|shareholders)\b/i;
/** 광고에만 나오는 문구. 권유 동사는 규제기관과 언론도 써서 일반 소송 용어와 묶으면 정상 기사가 걸린다. */
const FIRM_PITCH = /\b(secure\s+counsel|lead\s+plaintiff|investor\s+counsel|law\s+firm)\b/i;
/** "NVDA Investors Have Opportunity to Lead NVIDIA Corporation Securities Fraud Lawsuit" */
const LEAD_LAWSUIT = /\bopportunity\s+to\s+lead\b.{0,120}\b(lawsuit|class\s+action)\b/i;
