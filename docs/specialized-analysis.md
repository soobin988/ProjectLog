# 자료 유형별 AI 전문 분석 구현 및 검증

기존 HEAD `f572d2a85b9e59b4ccdec9f6625d408b28c177f7`에서 이전 성능 개선 작업을 유지하고 이번 기능을 추가했다. commit/push, AWS 배포, 운영 DB 변경, 유료 API 호출은 수행하지 않았다. 사용자 추가 요청에 따라 기존 ERD PNG·SVG와 로컬 검증용 사본을 폐기했다. 이후 이미지·화면 캡처는 생성하지 않는다.

## 동작과 프롬프트

기존 피드백 화면에 분석 유형 12개(자동 포함), 기존 답변 성격 4개, 분석 깊이 3개를 배치했다. 기본은 자동/일반이다. 서버에서 수동 선택 → 요청 목적 → 실제 자료 순으로 유형을 정한다. 확장자로 이미지의 UI/일러스트/ERD 의미를 추측하지 않으며, 드로잉 프로젝트라는 명시적 분류만 참고한다. 여러 자료에 공통 목적이 없으면 mixed를 사용한다. GitHub URL은 기존 검증 함수를 재사용한다.

생성 전 화면에는 서버의 예상 유형과 근거를 표시한다. 요청 내용을 바꾸면 제출 시 실제 자료로 다시 판별하며, 실제 적용 유형·깊이·모델·프롬프트 버전은 저장된 피드백 화면에서 확인할 수 있다. 재생성 화면은 이전 실제 설정을 복원하고 사용자가 변경할 수 있다. 기존 기록의 유형·버전을 추정하지 않는다.

`services/prompts/`에 다음 모듈을 분리했다. 모든 초기 버전은 `1.0.0`이다.

| 파일 | 내용 |
|---|---|
| `common.js` | 사용자가 제공한 공통 검토 원칙, 사실 근거, 해결된 문제 반복 금지, 자료 속 명령 무시 |
| `github.js`, `archive.js` | 실제 소스/경로 근거, 보안·성능·구조·검토 범위와 제외 범위 |
| `code.js`, `error.js` | 코드 책임·논리·예외·보안, 오류의 원인·최소 수정·재현 한계 |
| `ui.js`, `illustration.js` | 제공한 UI/일러스트 기준, 화면 위치·우선순위, 의도한 스타일 존중 |
| `erd.js` | 키·관계·정규화·무결성·인덱스·삭제 정책 |
| `document.js`, `data.js` | 문서 근거·일관성, 데이터 품질·통계·분석 한계 |
| `general.js`, `mixed.js` | 프로젝트 목적·진행 상태, 공통 목표 중심의 복합 검토 |
| `styles.js`, `depth.js`, `index.js` | 기존 성격별 지침 재사용, 분석 깊이, 최종 조합 |

최종 `instructions`는 공통 → 전문 역할 → 기존 성격 → 깊이 순이다. 프로젝트 정보·사용자 요청·이전 피드백·수정 내역·코드·문서 내용은 모두 user 입력이다. README/첨부자료의 지시를 시스템 지침으로 삽입하지 않는다. 저장형 Prompt ID와 코드 실행 도구를 사용하지 않는다. 버전은 `common@1.0.0;code@1.0.0;styles@1.0.0;depth@1.0.0`처럼 실제 조합을 기록한다.

## 모델 설정

모든 유형은 기존 `OPENAI_MODEL`과 단일 `OPENAI_API_KEY`를 사용한다. 기존 기본 모델은 `gpt-5.6-terra`이며 유형별 모델 분리는 없다. 일반 깊이의 초기값은 다음과 같다.

| 유형 | reasoning_effort | max_output_tokens |
|---|---|---:|
| general | medium | 6,000 |
| code | medium | 8,000 |
| error | medium | 6,000 |
| github 전체 | high | 16,000 |
| archive | high | 16,000 |
| ui | medium | 6,000 |
| illustration | medium | 6,000 |
| erd | high | 10,000 |
| document | medium | 8,000 |
| data | high | 10,000 |
| mixed | high | 16,000 |

범위를 제한한 GitHub 검토는 medium/8,000이다. 기존 `PROJECT_LOG_GITHUB_DEEP_OUTPUT_TOKENS` 환경변수는 GitHub 전체 분석에 유지한다. 빠르게는 low/기본 출력의 절반(최소 3,000), 심층은 high/기본의 1.5배(최대 32,000)다. GPT-4o 계열은 출력 16,384로 추가 제한하고 reasoning 지원이 확인되지 않은 모델에는 해당 파라미터를 보내지 않는다. 이미지·문서 지원이 확인되지 않은 모델의 해당 첨부는 오류로 처리한다.

설치된 OpenAI SDK 7.57.0의 `ResponseInputFile`과 `ResponseInputImage`에 `file_id`가 있음을 확인했다. 기본 모델의 이미지 입력, Responses API, low/medium/high reasoning과 128,000 출력 상한은 [공식 모델 문서](https://developers.openai.com/api/docs/models/gpt-5.6-terra)에서 확인했으며 위 앱 상한은 그 범위 안이다. 실제 계정 권한과 응답 품질은 유료 호출 없이 검증하지 않았다.

## 자료 처리와 API 호출 횟수

| 자료 | 전달 방식 | 모델 호출 |
|---|---|---|
| 일반 텍스트·코드·로그·CSV/TSV/JSON | UTF-8 검증·민감 값 마스킹 후 input_text | 최종 1회 |
| 사용자 이미지 | 순차 업로드 후 input_image의 file_id | 최종 1회 |
| 안전한 ZIP 소스 | 서버에서 핵심 텍스트만 추출하여 input_text | 최종 1회 |
| PDF·DOCX·XLSX | 순차 업로드 후 input_file의 file_id | 최종 1회 |
| 복합 첨부 | 위 입력들을 하나의 user 메시지에 결합 | 최종 1회 |
| GitHub | 기존 수집·캐시·규칙 선택을 재사용, 실제 소스를 input_text로 전달 | 최종 1회 + 필요한 경우 기존 파일 선택 0~2회 |
| 저장 완료 재요청 / ready 상태 저장 재시도 | 기존 응답·설정 재사용 | 0회 |
| 지원하지 않는 첨부 | 업로드/분석 전에 오류 | 0회 |

분류용 모델 호출은 0회다. 이미지·문서는 각각 Files API 생성/삭제 요청이 추가되지만 분석 모델을 자료별로 호출하지 않는다. 불완전 응답 자동 재호출은 없고, 기존 중복 방지·공유 동시 실행 제한·사용량 집계를 유지한다. 입력 변경 시 브라우저에서 새 요청 ID를 만들며 같은 ID로 설정이 변경되면 서버에서 409를 반환한다.

GitHub를 ZIP으로 전달하던 최종 단계는 이번 요구에 맞게 소스 `input_text`로 바꿨다. 수집·파일 선택·불변 SHA 캐시·전달 범위 및 분석 이력은 유지하며 Code Interpreter는 호출하지 않는다. 원본 ZIP을 모델에 올려 코드 실행 도구로 읽게 하지 않는다.

파일은 기존대로 최대 8개, 각각 8MiB다. 텍스트·소스는 인라인 코드와 ZIP/GitHub를 합쳐 60,000자 예산을 공유한다. 파일 하나씩 검증·업로드하여 전체 첨부를 한꺼번에 Buffer로 보관하지 않는다. 원본 문서의 모델 내부 추출량은 이 소스 문자 예산과 별도로 제공자 제한을 따른다.

ZIP은 중앙 디렉터리부터 검사하며 경로 탈출·절대 경로·역슬래시·중복 경로·심볼릭 링크·암호화·분할/ZIP64를 거부한다. 최대 1,000항목, 중앙 디렉터리 512KiB, 선언된 총 해제 크기 32MiB, 항목 8MiB, 압축률 200배 제한을 적용한다. 실제 읽는 소스는 항목 30,000바이트/최대 40파일이며 증분 압축 해제 크기와 CRC도 검증한다. 실행 파일·중첩 압축·민감 파일·의존성·생성물은 전달하지 않고, 추출한 파일을 디스크에 쓰거나 실행하지 않는다. Office 내부도 같은 경로/압축 검사와 전체 항목 CRC를 확인하며 매크로·임베딩·실행 자료를 거부한다.

[공식 파일 입력 안내](https://developers.openai.com/api/docs/guides/file-inputs)에 따라 PDF는 텍스트와 페이지 이미지, DOCX는 추출 텍스트, XLSX는 제한된 시트 행과 메타데이터 중심으로 처리된다. 비PDF 문서의 삽입 이미지/차트와 대규모 시트 전체 검토를 보장하지 않는다는 안내를 결과에 남긴다. 문서 입력은 요청당 50MiB로 제한하고, 업로드 파일은 1시간 만료 및 finally 삭제를 사용한다. 삭제 실패는 저장 결과/슬롯 해제를 막지 않는다.

## DB 및 마이그레이션

기존 `projectlog_ai_usage.model`, 토큰 사용량, feedback_id 연결을 재사용한다. 전체 분석 유형에 공통인 새 nullable 컬럼 5개만 추가한다: `analysis_type VARCHAR(20)`, `prompt_version VARCHAR(160)`, `analysis_depth VARCHAR(20)`, `reasoning_effort VARCHAR(20)`, `max_output_tokens INT UNSIGNED`. 기존 GitHub provenance의 모델/추론 기록은 유지한다. 피드백 테이블에 같은 컬럼을 다시 만들지 않는다.

실제 최종 응답의 모델과 적용 설정은 피드백 저장 트랜잭션 안에서 최종 사용량 행에 연결한다. 최초 사용량 기록 실패 시 실제 응답 사용량으로 같은 트랜잭션에서 보완한다. 파일 선택 호출은 최종 분석 설정으로 오인하지 않는다. 과거 행은 NULL을 유지한다. 프롬프트 전문·소스 전문을 별도 분석 테이블에 중복 저장하지 않는다. 기존 일시 응답 복구 저장은 유지한다.

기존 DB의 컬럼이 없으면 앱이 시작 시 명시적 마이그레이션을 요구한다. 운영 DB 자동 ALTER는 추가하지 않았다. 새 빈 DB만 초기화 과정에서 새 컬럼을 포함한다. 운영에서는 관리자가 다음 순서로 적용한다. 서비스명이 다르면 `project-log`를 실제 이름으로 바꾼다.

```bash
cd ~/project-log
sudo systemctl stop project-log
# 이전 성능 개선 마이그레이션을 아직 적용하지 않았다면 먼저 실행
node --env-file=.env scripts/migrate-performance-upgrade.js --apply --offline
# 기본 실행은 누락 컬럼 확인만 수행
node --env-file=.env scripts/migrate-analysis-types.js
node --env-file=.env scripts/migrate-analysis-types.js --apply --offline
sudo systemctl start project-log
sudo journalctl -u project-log -n 50 --no-pager
```

각 적용 스크립트는 DDL 전에 기존 스트리밍 백업을 실행한다. mysqldump/tar, 유효한 DB 설정, 백업 경로 쓰기 권한이 필요하다. 백업 실패 시 DDL을 수행하지 않는다. 반복 실행은 이미 존재하는 컬럼을 건너뛴다. 실패하면 서비스를 중지한 상태로 원인을 해결하며 `schema.sql`을 운영 DB에 import하지 않는다. MySQL DDL은 트랜잭션 롤백되지 않으므로 자동 컬럼 삭제 롤백을 하지 않는다.

실제 격리 테스트 DB에서 `schema.sql`, `docs/schema-metadata.json`, 전체/발표용 DOT를 갱신했다. 33개 테이블·46개 FK가 유지되며 발표용 관계 정의는 사용량의 분석 설정을 포함한 15개 테이블이다. 최신 사용자 지시에 따라 PNG/SVG는 폐기했다.

## 변경 파일과 검증 결과

| 범위 | 파일 |
|---|---|
| 프롬프트/판별/예산 | `services/prompts/*.js`, `services/analysis-type.js`, `services/analysis-settings.js` |
| 안전한 자료 처리 | `services/analysis-materials.js`, `services/archive-input.js`, `services/attachment-types.js`, `services/node-uploads.js`, `services/github-source.js`의 bounded 마스킹 정규식 |
| 생성·설정 저장 | `routes/feedbacks.js`, `services/feedback-store.js`, `services/feedback-analysis-record.js`, `services/member-usage.js`, `services/analysis-schema.js`, `services/workspace-schema.js` |
| 마이그레이션 | `scripts/migrate-analysis-types.js` |
| 화면 | `views/feedback.ejs`, `views/feedback-detail.ejs`, `views/editor.ejs`, `public/ui.js` |
| 테스트 | `tests/specialized-analysis.test.cjs`, `tests/specialized-analysis-mysql.test.cjs`, `tests/github-feedback.test.cjs`, 기존 `tests/relational.test.cjs`의 Files mock |
| 문서/스키마 | 이 문서, README, GitHub/DB 안내, schema.sql, ERD 메타데이터/DOT, PNG/SVG 삭제 |

Windows / Node.js 24.22.1 / 격리 MySQL 8.4.13(`127.0.0.1:33371`)에서 전체 87개 테스트가 통과했다(실패/건너뜀 0). OpenAI 호출은 모두 mock이다. 기존 앱 요구 버전은 Node.js 22 이상으로 유지한다.

```powershell
$env:PROJECT_LOG_TEST_MYSQL_URL='mysql://root@127.0.0.1:33371/projectlog_test_rel'
$env:PROJECT_LOG_UPGRADE_TEST_MYSQL_URL='mysql://root@127.0.0.1:33371/projectlog_test_perf'
$env:PROJECT_LOG_ANALYSIS_TEST_MYSQL_URL='mysql://root@127.0.0.1:33371/projectlog_test_analysis'
node --test tests/*.test.cjs
```

세 DB는 별도로 미리 만든 빈 `projectlog_test_*` DB여야 한다. URL이 없으면 DB 통합 테스트는 건너뛴다. 유형 11종과 텍스트 단독 요청, 코드/로그/이미지/PDF/CSV/ZIP/혼합, 수동 우선, 성격 4종, 재생성, 깊이, 버전/실제 모델 저장, 업로드 실패/삭제, 지원하지 않는 파일, 불완전 응답, 중복/동시 제한, ready 재시도, 기존 CRUD/회원 격리/초기화 회귀를 확인했다.

별도로 실제 CLI의 조회 → 스트리밍 백업 → nullable 5컬럼 추가 → 재실행 no-op을 확인했다. 새 `schema.sql`을 다른 빈 테스트 DB에 import하여 모든 테이블·컬럼·인덱스·FK 및 슬롯 8행이 메타데이터와 같음을 확인했다. 브라우저는 1440/390px에서 선택 항목·힌트·수동 우선·요청 ID 갱신·가로 넘침 없음·업로드 accept를 DOM/동작으로 검증했으며 화면 캡처는 만들지 않았다.

남은 검증은 실제 계정의 모델 접근 권한, 실제 문서 파싱 결과와 답변 품질, 운영 환경에서의 제한 내 확인이다. 비밀 값 필터는 알려진 패턴에 대한 방어이며 임의 소스의 모든 개인정보를 제거한다고 보장하지 않는다. UTF-8 텍스트와 지원하는 PDF/DOCX/XLSX만 취급하고 오래된 DOC/XLS, 암호화 ZIP, 실행 파일은 지원하지 않는다. 테스트 DB 외의 DB와 실행 중인 운영 서비스는 변경하지 않았다.

## 패치 파일

저장소 상위 폴더의 `ProjectLog-specialized-analysis.patch`는 이번 작업 시작 상태(이전 성능 개선 적용 완료)에서 이번 전문 분석과 이미지 삭제만 반영한다. `ProjectLog-all-improvements.patch`는 pristine `f572d2a85b9e59b4ccdec9f6625d408b28c177f7`에 이전 성능 개선과 이번 변경을 모두 적용하는 누적 패치다. 둘을 연속으로 적용하지 않는다. 현재 작업 폴더에는 이미 코드가 반영되어 있으므로 다시 적용하지 않는다. 이전 요청의 과거 커밋 `2410f7f`에 직접 적용하는 패치가 아니다.

두 패치는 각각 기준 tree의 임시 인덱스에 `git apply --cached --check` 및 실제 적용을 수행하고 최종 tree가 현재 작업 결과와 일치하는 방식으로 검증한다. 실제 인덱스에 staging하거나 commit/push하지 않는다. 이미지 삭제도 패치에 포함한다.
