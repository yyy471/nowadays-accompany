/** 活动续行会更新 execution_id；用最初唤醒的执行定位当时已经启动的最近一次活动。 */
export const activityForExecution = `SELECT a.activity_id
  FROM execution_tasks et JOIN autonomy_activities a ON a.task_id = et.task_id AND a.role_id = x.role_id
  JOIN executions current ON current.execution_id = a.execution_id
  WHERE et.execution_id = x.execution_id AND et.relation IN ('initiates','continues')
    AND CASE WHEN current.trigger_type = 'autonomous' AND current.created_at = a.started_at
                   AND current.window_id = a.window_id THEN current.rowid
      ELSE COALESCE((SELECT MIN(first.rowid) FROM executions first JOIN execution_tasks started
        ON started.execution_id = first.execution_id AND started.task_id = a.task_id
         AND started.relation IN ('initiates','continues')
        WHERE first.role_id = a.role_id AND first.window_id = a.window_id
          AND first.trigger_type = 'autonomous' AND first.created_at = a.started_at), current.rowid)
      END <= x.rowid
  ORDER BY a.started_at DESC, a.rowid DESC LIMIT 1`;
