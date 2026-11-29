# 서버 부하 최적화 및 ERD 검증 보고서

기준 HEAD: `f572d2a85b9e59b4ccdec9f6625d408b28c177f7`. 작업 시작 시 변경 파일 없음. Windows의 격리된 MySQL 8.4.13, Node.js v24.22.1에서 검증했다. 운영 DB 접근, 유료 OpenAI 호출, git commit/push, AWS 배포는 수행하지 않았다. 앱의 Node.js 최소 요구 버전은 기존 22 이상으로 유지한다.

## 1. 기존 ERD 패치 적용 상태

`feedbacks.revision_id`, `fk_feedback_revision`, `uq_feedback_id_node`, `fk_action_feedback_node`, `latestActionSuccessRate`, 기존 무결성 마이그레이션·요청 정리 스크립트, 복합 FK 그룹화, 미분류 테이블 포함 로직은 이미 구현되어 있었다. 재적용하지 않았다. 기존 피드백의 분석 버전을 최신 수정본으로 채우지 않는다. 기존 DB에서 새 앱을 시작했는데 신규 분석 테이블이 없으면 503 오류로 수동 마이그레이션을 요구하며, 새 테이블을 운영 DB에 자동 생성하지 않는다. 빈 DB 초기화는 신규 테이블까지 생성한다.

## 2. 실제 발견한 문제

- `refreshWorkspace()`가 조회 옵션을 잃고 전체 회원 데이터를 읽었다. 생성 결과 저장을 위해 전체 이력까지 다시 읽는 구조였다.
- 형광펜·밑줄·고정·채택·조치 기록이 전체 프로젝트 상태 비교와 노드 upsert를 거쳤다. MySQL JSON의 키 순서와 입력 객체의 키 순서 차이도 불필요한 변경 판정을 만들었다.
- 프로젝트 목록의 노드 스트립이 코드·피드백·이력까지 조회했다. 반면 대시보드와 프로젝트 목록의 최초 조회, Todo 완료 날짜 필터는 이미 부분 조회/범위 비교를 사용했다.
- 큰 GitHub 저장소는 같은 파일 목록을 두 차례 선택 모델에 전달할 수 있었다. blob 캐시 키에 커밋이 포함되어 파일 SHA가 같아도 새 커밋에서 다시 내려받았다. tree 캐시와 동시 다운로드 병합은 없었다.
- GitHub 분석의 커밋·검토 경로를 조회할 정규화된 분석 이력 테이블이 없었다.
- 회원 통계의 중복 집계, 조치 이력 중복 스캔, 대시보드의 완료 날짜 함수 조건이 있었다.
- 기존 ERD/메타데이터가 초기화 코드와 일치하지 않았다.

## 3. 수정한 파일과 이유

| 파일 | 수정 이유 |
|---|---|
| `db.js`, `services/workspace-store.js` | refresh 옵션 보존, 읽기 전용 부분 조회, 표시 수정의 대상 노드·피드백 제한, 스트립 요약 조회 |
| `services/feedback-store.js`, `routes/feedbacks.js` | 생성 결과/부분 수정 전용 트랜잭션, 현재 회원 generation과 workspace version 보호, 저장 재시도 |
| `services/repository-analysis.js`, `services/workspace-schema.js` | 피드백과 같은 트랜잭션에서 분석 메타데이터 저장, FK collation 일치, 기존 DB의 자동 마이그레이션 차단 |
| `services/github-selection.js`, `services/github-source.js` | 실제 파일명·질문·상대 import 기반 선택, 필요한 경우에만 AI 보완, 선택 실패 시 규칙 기반 결과 유지 |
| `services/github-cache.js`, `.env.example` | blob/tree 통합 메모리 한도, SHA 재사용, 요청 병합, 만료·중복 집계 방지 및 설정 |
| `services/openai-settings.js` | 일반/전체 심층 분석 예산 분리, 확인된 모델 계열에만 reasoning 전달 |
| `services/member-usage.js` | 사용량 행의 프로젝트·노드 소유권과 연결된 피드백의 소속 검증 |
| `services/workspace-statistics.js`, `services/dashboard-data.js` | 동일 의미 집계 재사용, 조치 통합 집계, 서울 날짜의 UTC 범위 조건 |
| `routes/projects.js`, `views/report.ejs` | 현재 조치 성공률과 전체 이력 성공률 구분 표시; 기존 디자인 사용 |
| `scripts/migrate-performance-upgrade.js` | 기본 감사 전용, 오프라인 명시·스트리밍 백업 후 적용, 반복 실행 |
| `scripts/export-schema.js`, `scripts/generate-erd.cjs` | FK 제약조건 개수, 분석 테이블, UNIQUE/NULL 표시와 라벨 가독성 |
| `scripts/benchmark-performance.cjs`, `scripts/benchmark-github.cjs` | 합성 데이터와 mock API로 재현 가능한 전후 측정 |
| `tests/*performance-upgrade*.cjs`, 기존 관련 테스트 | 실 DB 트랜잭션·실패·재시도·회귀 검증, 변경된 저장 경계와 선택 전략 반영 |
| `sql/schema.sql`, `docs/schema-metadata.json`, ERD의 DOT/PNG/SVG | 격리 DB에서 추출한 실제 스키마로 재생성 |
| 이 문서, `docs/performance-measurements.json`, GitHub 기능 문서 | 적용·복구 방법, 원시 측정 결과와 검증 한계 |

## 4. 유지한 기능

HTML/EJS/CSS 디자인, route와 URL, MySQL2, 일반/Google 로그인, 회원 격리, CSRF, 트랜잭션, 파일 업로드, 프로젝트/노드/수정 이력/포트폴리오/Todo 기능, 피드백 ID, ready 응답 복구, 중복 생성 방지를 유지했다. 프로젝트 상세·리포트는 실제로 코드와 피드백을 표시하므로 그 본문을 생략하지 않는다. 필요한 수정 이력/조치 이력 화면도 유지한다. Redis, Docker, 큐, 별도 운영 서버나 새 조치 이력 테이블은 추가하지 않았다. `services/todo-list.js`는 이미 서울 날짜를 UTC 범위로 비교하므로 수정하지 않았다.

## 5. DB 조회·쓰기 비교

동일한 합성 데이터로 별도 DB를 만들고 같은 프로세스 환경에서 템플릿을 예열한 뒤 요청별 1회 측정했다. SQL 수에는 인증·사용량 기록·요청 예약도 포함하며 BEGIN/COMMIT/ROLLBACK은 제외한다. 바이트는 반환 행의 UTF-8 JSON 직렬화 크기이며 MySQL 네트워크 바이트가 아니다. 세부 행 수와 작은 데이터 측정값도 JSON에 포함했다.

큰 데이터: 프로젝트 40개, 노드 1,000개, 수정 이력 3,000개, 피드백 2,000개, 조치 6,000개.

| 요청 | SQL 전→후 | 쓰기 전→후 | 조회 행 전→후 | 조회 바이트 전→후 |
|---|---:|---:|---:|---:|
| 대시보드 | 13→13 | 0→0 | 165→165 | 39,668→34,638 |
| 프로젝트 상세 | 10→10 | 0→0 | 332→332 | 239,025→233,995 |
| 프로젝트 스트립 | 8→4 | 0→0 | 292→67 | 225,752→14,112 |
| 피드백 생성 요청·저장 | 47→31 | 16→12 | 12,419→53 | 11,292,308→16,710 |
| 형광펜 변경 | 19→12 | 5→3 | 334→47 | 239,781→12,891 |
| 같은 형광펜 재적용 | 18→9 | 4→0 | 334→47 | 239,817→12,963 |

작은 데이터(프로젝트 3개, 노드 15개, 이력 45개, 피드백 30개, 조치 90개)에서도 SQL/쓰기 수는 위와 동일했다. 피드백 생성 요청의 조회 결과는 212,501→8,096바이트였다. 조회 대상 프로젝트 수가 많아져도 생성 저장 경로가 회원의 모든 노드·코드·이력을 다시 가져오지 않는다. 사이드바에 필요한 프로젝트 목록은 유지한다.

`userStatistics()`는 동일 결과를 확인하면서 7→4회로 줄였다. 조치 집계 CTE 변경은 두 쿼리의 모든 반환 값이 일치함을 확인했고 EXPLAIN ANALYZE와 7회 실행을 비교했다. 전체 프로젝트 통계의 중앙값은 105.67→75.28ms였다. 실행 계획 원문을 JSON에 보관했다. 근거 없이 인덱스를 추가하거나 FK용 인덱스를 제거하지 않았다.

## 6. GitHub API 호출 비교

50개 텍스트 파일 중 동일한 관련 파일 5개를 전달하는 mock 저장소로 비교했다. 원격 네트워크 지연을 재현한 수치는 아니다.

| 시나리오 | GitHub 조회 전→후 | 선택 AI 전→후 | 전달 파일 수 |
|---|---:|---:|---:|
| 첫 조회 | 8→8 | 2→0 | 양쪽 5개 |
| 동일 커밋 재조회 | 3→2 | 2→0 | 양쪽 5개 |
| 새 커밋·동일 tree/blob | 8→2 | 2→0 | 양쪽 5개 |
| 콜드 캐시 동시 요청 2건 | 16→10 | 4→0 | 양쪽 요청마다 5개 |

공개 상태 확인과 최신 커밋 조회는 매번 실행한다. tree는 SHA 기준 1분, blob은 저장소+SHA 기준 15분 재사용한다. 다운로드 중인 같은 키는 Promise를 공유한다. 문자열의 UTF-16 크기를 계상한 통합 캐시는 기본 8MiB·최대 256개이며 만료 항목과 중복 키의 바이트를 제거한다. 설정은 1~32MiB 범위의 `PROJECT_LOG_GITHUB_CACHE_BYTES`다. 캐시 한도는 프로세스 전체 RSS의 상한이 아니다.

## 7. OpenAI API 호출 비교

규칙으로 판단 가능한 위 사례는 선택 2회+최종 분석 1회에서 최종 분석 1회로 줄었다. 불명확한 질문은 선택 모델을 보완 수단으로 사용하며, 선택 실패 시 이미 읽은 규칙 기반 파일을 전달한다. import 의존 파일은 가능한 한 모델 호출 없이 찾는다. 같은 manifest/본문을 반복 전송하지 않는다. ZIP 생성·업로드와 Code Interpreter 열람 흐름은 유지했다.

일반 텍스트·이미지 및 부분 코드 검토는 기존 medium/6,000을 사용한다. 소스가 확보된 저장소 루트에 대한 명시적인 전체·심층 검토만 high/기본 16,000을 사용한다. `PROJECT_LOG_GITHUB_DEEP_OUTPUT_TOKENS`로 6,000~32,000 범위에서 조정할 수 있으며 실제 배포 모델 한도를 확인해야 한다. GitHub 링크만 있다는 이유로 high로 바꾸지 않는다. 알려진 reasoning 모델 계열이 아닌 경우 reasoning 필드를 보내지 않으며 `gpt-4.1`로 이 동작을 확인했다. 실제 유료 모델 품질·비용은 측정하지 않았다.

## 8. 메모리 사용량 비교

큰 데이터의 피드백 생성 요청에서 종료 시 RSS는 173.29→127.32MiB, heapUsed는 50.34→33.33MiB였다. 해당 요청 동안의 heapUsed 증가는 18.71→1.90MiB였다. JSON에는 모든 요청의 RSS/heapUsed와 시작 대비 변화량을 기록했다. `--expose-gc`로 각 측정 직전 GC를 요청했지만 RSS는 OS·할당자와 이전 요청의 영향을 받으므로 일반적인 개선율로 해석하지 않는다. MySQL은 양쪽 모두 로컬 인스턴스의 32MiB buffer pool을 사용했다.

## 9. 응답 시간 비교

큰 데이터의 단일 예열 측정값이다. 외부 API는 mock이며 실 운영 지연·동시 사용자 부하는 포함하지 않는다.

| 요청 | 전(ms) | 후(ms) |
|---|---:|---:|
| 대시보드 | 77.14 | 87.39 |
| 프로젝트 상세 | 236.10 | 215.21 |
| 프로젝트 스트립 | 132.51 | 31.35 |
| 피드백 생성 요청·저장 | 444.86 | 65.18 |
| 형광펜 변경 | 95.60 | 20.62 |
| 동일 표시 재적용 | 84.43 | 8.41 |

대시보드의 단일 측정은 오히려 느렸다. 대시보드 SQL 수를 줄였다고 주장하지 않는다. 숫자보다 SQL 수·조회 범위·쓰기가 실제로 줄었는지를 우선 평가해야 한다.

## 10. 신규 테이블과 FK

`feedbacks 1 : 0..1 repository_analyses`. PK/FK `feedback_id`는 `feedbacks.id`의 CHAR(36), 문자셋, collation을 조회해 일치시킨다. 삭제 시 CASCADE다. URL/저장소명/실제 커밋/ref/scope/검토 경로/제외·후보 수/coverage/모델/reasoning/시각만 보관한다. 코드 전문이나 중복 소유권 ID는 저장하지 않는다.

`analyzed_files`는 모델이 실제 열었다고 보고한 경로를 전달된 파일 목록과 대조한 결과다. 경로·커밋을 임의 생성하지 않으며, 열었다고 보고한 유효한 파일이 없거나 GitHub 수집에 실패하면 성공 이력 행을 만들지 않는다. coverage에는 `model-reported-file-inspection`임을 명시한다. 모델의 자기 보고가 실제 의미 있는 검토를 보장하는 것은 아니다. 피드백과 이력을 같은 트랜잭션으로 저장하고 ready 재시도는 기존 PK를 재사용한다. 과거 피드백은 소급하여 채우지 않는다.

## 11. 마이그레이션·복구

`scripts/migrate-performance-upgrade.js` 기본 실행은 감사 전용이다. 기존 ERD FK가 확인되지 않거나 소속 불일치가 있으면 중단하며 ID를 바꾸거나 데이터를 삭제하지 않는다. `--apply --offline`에서만 기존 `backup.cjs`의 `mysqldump --quick` 스트리밍 백업과 업로드 백업을 완료한 뒤 신규 테이블을 생성한다. 기존 ERD 마이그레이션은 자동 실행하지 않는다.

테스트에서는 실제 격리 DB에 대해 감사→스트리밍 백업·적용→백업·재적용→감사를 실행했고 모든 관계 검사값은 0이었다. 실패한 백업 뒤에는 DDL이 실행되지 않는 것도 테스트했다.

MySQL DDL은 암묵적으로 커밋하므로 트랜잭션 롤백에 의존하지 않는다. 실패하면 앱을 중지한 채 테이블/제약조건 상태와 오류를 확인한다. 이 변경은 재실행 가능하지만 상태 확인 후에 실행한다. 복구가 필요하면 백업을 새로운 빈 DB에 복원하고, 업로드 스냅샷도 별도 위치에서 검증한 뒤 연결을 전환한다. 유일한 DB/업로드 사본에 덮어쓰지 않는다. 기존 DB에는 `schema.sql`을 import하지 않는다.

## 12. 통합 테스트 결과

격리 MySQL에서 기존 전체 회귀 테스트와 신규 트랜잭션 테스트를 실행했으며 **71개 통과, 실패 0개, 생략 0개**다. 회원 격리, 프로젝트/노드 CRUD, 수정 이력, 첨부 파일, 재생성·채택·표시·조치, Todo, 포트폴리오, 중복 요청, 낙관적 충돌, 생성 중 노드 수정/삭제, 버전 삭제, generation 변경, ready 저장 재시도, 메타데이터 오류 시 전체 롤백, 서울 자정 경계, 마이그레이션 반복/백업 실패를 포함한다. 외부 API는 mock이다.

추가로 빈 DB `schema.sql` import 후 테이블/컬럼/인덱스/FK 메타데이터를 초기화 코드의 실제 DB와 전부 대조했다. 슬롯 8개 초기 데이터도 확인했다. 기존 테넌트 정보와 운영 데이터는 테스트에 사용하지 않았다.

## 13. ERD 생성 결과

격리된 초기화 DB에서 추출한 33개 테이블·46개 FK 제약조건을 전체 ERD에 반영했다. FK 컬럼 수는 47개이며 복합 FK 때문에 제약조건 수와 다르다. 발표용은 14개 테이블·16개 관계다. 요청·슬롯·수정본 FK·복합 FK·분석 이력이 전체 ERD에 포함된다. PK/FK/UQ와 NULL 여부, 전체 도면의 UNIQUE 조합, 1:N과 1:0..1을 표시한다.

`projectlog_erd.png`(4800×1896), `.svg`, `projectlog_erd_presentation.png`(3200×2743), `.svg`, 두 DOT와 스키마 JSON/SQL을 생성했다. PNG를 시각 확인했고 SVG 노드 경계 검사에서 테이블 겹침은 0건이었다. 관계가 많은 전체 도면에는 선 교차가 남으며 SVG 확대 열람을 권한다. 클러스터 제목과 관계 라벨에는 흰색 배경선을 적용해 선이 글자를 가리지 않도록 했다. 기존 색상과 테이블 스타일은 유지했다.

## 14. 남은 문제·검증 한계

- Node.js 22 실제 런타임과 EC2/Nginx/systemd 환경에서는 실행하지 않았다. 검증 런타임은 Node.js 24다.
- 실제 유료 OpenAI 호출, 모델의 분석 품질 및 컨테이너 도구의 실제 비용은 검증하지 않았다. 모델 자체 보고의 한계는 coverage에 남긴다.
- 상대 import 자동 추적은 JS/TS 중심이다. 다른 언어는 실제 파일의 기본 규칙과 질문에 따른 파일명 선택, 필요한 AI 보완을 사용한다.
- 메모리 한도는 캐시가 보관한 문자열의 계상 크기다. 네트워크 응답/JSON 파싱/ZIP/앱 전체의 메모리까지 8MiB로 제한하지 않는다.
- 성능은 작은/큰 합성 데이터의 관측값이며 통계적으로 검증한 운영 개선율이 아니다. EC2 사양, DB 버전, 데이터 분포에 따라 재측정해야 한다.
- 여러 선택적 관계의 소유권은 애플리케이션 검증에 의존한다. 모든 중복 소속을 DB 제약조건만으로 보장한다고 주장하지 않는다.
- 새 DB 기준 export에는 예전 환경에만 남은 `legacy_records` 컬럼이나 `portfolio_categories` 테이블이 없다. 마이그레이션은 그 데이터를 삭제하지 않는다. 운영 ERD를 만들 때는 안전한 복사 DB의 실제 메타데이터로 재추출해야 한다.

## 15. AWS EC2 업데이트 명령

현재 변경은 커밋·업로드하지 않았다. 먼저 변경 내용을 검토한 뒤 별도로 승인한 소스를 서버에 반영해야 한다. 아래는 서버 프로젝트 폴더에서 코드가 반영된 후의 실행 순서다. `mysqldump`, `tar`, DB 백업 권한과 백업 디스크 공간이 필요하다. 기존 환경 파일·업로드 경로 설정을 유지한다.

```bash
sudo systemctl stop project-log
npm ci
# systemd와 같은 환경 파일을 읽어 감사만 실행한다.
sudo systemd-run --wait --pipe --collect \
  --property=User=ubuntu --property=WorkingDirectory="$PWD" \
  --property=EnvironmentFile=/etc/project-log.env \
  /usr/bin/node scripts/migrate-performance-upgrade.js
# 감사 결과를 확인한 뒤 명시적으로 적용한다. 적용 전에 스트리밍 백업이 실행된다.
sudo systemd-run --wait --pipe --collect \
  --property=User=ubuntu --property=WorkingDirectory="$PWD" \
  --property=EnvironmentFile=/etc/project-log.env \
  /usr/bin/node scripts/migrate-performance-upgrade.js --apply --offline
sudo systemctl start project-log
sudo systemctl status project-log --no-pager
sudo journalctl -u project-log -n 50 --no-pager
```

`User=ubuntu`, `/usr/bin/node`, 작업 폴더는 실제 `project-log.service` 값과 일치시켜야 한다. 위 transient unit은 마이그레이션 명령을 기존 앱 사용자/환경으로 1회 실행하기 위한 것이며 앱 운영 방식을 바꾸지 않는다. 환경 파일은 셸 스크립트가 아니므로 `source`로 읽지 않는다. 서비스 파일을 바꾸지 않았으면 daemon-reload는 필요 없다. 실패 시 start 단계로 넘어가지 말고 백업·마이그레이션 로그와 복구 절차를 확인한다. 시작 후 Google 로그인, 기존 기록·첨부, 피드백/표시 수정과 리포트를 확인한다.

벤치마크 재현은 `PROJECT_LOG_TEST_MYSQL_URL`을 비어 있는 loopback `projectlog_test_benchmark_*` DB로 지정한 후 `node --expose-gc scripts/benchmark-performance.cjs <소스경로> small|large <결과.json>`으로 실행한다. 같은 DB에 재실행해 데이터를 지우지 않으며 비어 있지 않으면 중단한다. GitHub mock 비교는 `node scripts/benchmark-github.cjs <이전소스경로> <현재소스경로> <결과.json>`이다.
