# 나은자리 (nameun-jari)

숙소·공간 예약 사이트. React + Vite 프론트엔드(Firebase Hosting)와 Firebase Functions(1st Gen, Node 22)로 구성.

## 배포 절차 (반드시 지킬 것)

master에 push되면 GitHub Actions(`.github/workflows/deploy.yml`)가 Hosting과 Functions를 자동 배포한다.
따라서 master push = 실제 사이트 반영이다. 아래 순서를 따른다.

1. **수정**: 세션 브랜치에서 작업한다. 이 단계에서는 master에 push하지 않는다.
2. **증빙 제출**: 배포 전에 사용자에게 다음을 보여준다.
   - 무엇을 왜 바꿨는지, 바뀐 파일 목록
   - `npm run build` 성공 여부
   - 화면 변경: 수정 전후 스크린샷 (모바일 360/412px, PC 폭)
   - Functions 변경: 해당 함수를 직접 실행해 본 결과 (예: 문자 본문 출력)
   - 다른 숙소 페이지 등 영향 범위 확인 결과
3. **승인**: 사용자가 "배포해"라고 하면 검토 완료로 본다. 승인 없이 master에 push하지 않는다.
4. **배포**: 승인 후 master에 직접 push한다 (PR/merge 불필요).
5. **배포 확인**: Actions 실행 결과와 실제 사이트(nameun-jari.web.app) 반영 여부를 확인해 보고한다.

Firestore 규칙/인덱스(`firestore.rules`, `firestore.indexes.json`)는 자동 배포에서 제외되어 있다. 바꿨다면 따로 알린다.

## 알아둘 점

- 기본 브랜치는 `master`.
- Functions 키(MMS, 카카오페이, 텔레그램)는 `functions.runWith({ secrets })`로 Firebase Secret Manager에서 주입된다. `.env` 파일은 없다.
- 숙소 페이지(Forest, Blon, OnOff, Mukho, Space)가 모두 루트에 `forest-page` 클래스를 공유한다. 한 페이지만 스타일을 바꿀 때는 전용 클래스를 붙인다 (예: `forest-pricing-table`).
- 예약 안내 문자는 `functions/mms.js`에 숙소별로 있다.
