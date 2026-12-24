# dalcomsZip

여러 압축파일을 한 번에 풀면서 겹치는 파일을 정리하는 압축 프로그램입니다. 맥과 윈도우용입니다.

## 중복 정리 방식

1. 압축파일을 이름순으로 하나씩 풉니다.
2. 이미 풀린 파일과 겹치면 **내용을 바이트 단위로 끝까지** 비교합니다.
3. 같으면 먼저 나온 하나만 남깁니다. 다르면 `이름_2.jpg`, `이름_3.jpg`로 저장합니다.

| 비교 기준 | 하나만 남기는 경우 | 어울리는 상황 |
|---|---|---|
| 같은 폴더의 같은 이름만 | 경로·이름·내용이 모두 같음 | 프로그램, 소스코드 (압축 1개일 때 기본) |
| 폴더가 달라도 이름과 내용이 같으면 | 이름·내용이 같음 | 나누어 받은 사진 백업 (여러 개일 때 기본) |
| 이름이 달라도 내용이 같으면 | 내용이 같음 | 용량을 최대한 줄일 때 |

- 폴더를 넘어 비교하면 앨범 폴더에 있던 사본이 빠질 수 있습니다. 어디에 있던 파일인지는 결과 화면과 CSV에 남습니다.
- 빈 파일(0바이트)은 폴더를 넘어서 정리하지 않습니다.
- 같은 작업을 다시 실행해도 파일이 늘어나지 않습니다.
- 원본 압축파일은 바꾸거나 지우지 않습니다.

## 그 밖의 기능

- 풀기: ZIP, 7Z, RAR, TAR(GZ/BZ2/XZ/ZST), ISO, CAB, DMG, LZH, WIM 등, 분할 압축과 암호 지원 (ALZ, EGG는 지원하지 않음)
- 압축: ZIP, 7Z, TAR, TAR.GZ, TAR.XZ, 압축 정도, AES-256 암호, 파일 이름 숨기기(7Z), 분할
- 풀기 전 미리 분석, 내용 보기·검색·일부만 풀기, 이상 검사
- 한글 이름 복원: 윈도우의 CP949 이름, 맥의 자소 분리 이름
- 디스크가 거부하는 이름(256자 이상, 잘못된 문자)은 이름을 바꿔 저장
- 압축 밖의 폴더에 파일을 쓰려는 악성 경로와 링크 차단

## 설치와 업데이트

[릴리스](https://github.com/HeesangLee/dalcomsZip/releases/latest)에서 받습니다.

| 파일 | 대상 |
|---|---|
| `mac-arm64.dmg` | Apple Silicon 맥 |
| `mac-x64.dmg` | Intel 맥 |
| `Setup.exe` | 윈도우 설치본 |
| `Portable.exe` | 윈도우 무설치본 |

맥에서는 [Homebrew](https://brew.sh)로도 설치할 수 있습니다.

```bash
brew install --cask HeesangLee/tap/dalcomszip
```

- 유료 인증서로 서명하지 않아 처음 열 때 보안 경고가 나올 수 있습니다.
- 앱을 켤 때 GitHub에서 새 버전을 확인하고, 있으면 오른쪽 위 버튼으로 알려 줍니다. 버튼을 눌러야 설치됩니다.
- 맥에서는 앱을 응용 프로그램 폴더로 옮겨 두어야 업데이트할 수 있습니다. 무설치본은 새 파일을 직접 받아야 합니다.

## 개발

```bash
npm install
```

| 명령 | 설명 |
|---|---|
| `npm start` | 실행 |
| `npm test` | 엔진 테스트 |
| `npm run test:ui` | 실제 앱을 띄우는 화면 테스트 (`APP=실행파일`로 빌드된 앱 검사) |
| `npm run dist:mac` | 맥 DMG (Apple Silicon, Intel) |
| `npm run dist:win` | 윈도우 설치본, 무설치본 (맥에서도 빌드됨) |

- `src/engine`: 화면과 분리된 엔진. `sevenzip.js`(7-Zip 실행), `merge.js`(중복 정리), `job.js`(여러 압축 처리), `names.js`(이름 규칙)
- `src/updater.js`: 업데이트 확인과 설치
- `src/main.js`, `src/preload.js`, `src/ui`: Electron 앱

### 새 버전 내기

1. `package.json`의 `version`을 올립니다.
2. `dist`를 비우고 `npm run dist:mac`, `npm run dist:win`을 실행합니다.
3. `v버전` 태그로 릴리스를 만들고 `dist`의 dmg, zip, exe, blockmap, `latest.yml`, `latest-mac.yml`을 모두 올립니다. yml이 빠지면 앱이 업데이트를 찾지 못합니다.
4. [homebrew-tap](https://github.com/HeesangLee/homebrew-tap)에서 `./bump.sh 버전`을 실행하고 올립니다.

압축 엔진은 [7-Zip](https://www.7-zip.org) 26입니다 (GNU LGPL, 일부 BSD, RAR 해제 코드는 unRAR 제한 조항). 사용권 문서는 앱의 `7zip/License.txt`에 들어 있습니다.
