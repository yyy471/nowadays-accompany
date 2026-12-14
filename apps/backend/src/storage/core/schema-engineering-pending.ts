// 宿主已验证的本机工程结果。结算与唤醒一并提交后清除，不包含租约与原生会话。
export const engineeringPendingSql = `
CREATE TABLE IF NOT EXISTS engineering_pending_results (
  job_id TEXT PRIMARY KEY REFERENCES engineering_jobs(job_id) ON DELETE CASCADE,
  result_json TEXT NOT NULL CHECK(json_valid(result_json))
);
`;
