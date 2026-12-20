// All queries alias agent_task_run as r. A follow-up choice is created later
// than its graph. A missing session/checkpoint must not revive it for seven
// more days. Legacy choices without a cursor retain their own deadline.
const deadline = "r.created_at + interval '7 days'";
export const taskExpiry = `CASE WHEN r.kind='choice' AND r.checkpoint->'proposal' ? 'cursor' THEN (
  SELECT least(${deadline}, p.expires_at)
  FROM app.agent_planning_session p JOIN app.checkpoints c ON c.thread_id=p.id
  WHERE (p.user_id,p.game_id,p.server_id,p.role_id,p.thread_id)=(r.user_id,r.game_id,r.server_id,r.role_id,r.thread_id)
    AND p.id=r.checkpoint #>> '{proposal,cursor,sessionId}'
    AND c.checkpoint_ns='' AND c.checkpoint_id=r.checkpoint #>> '{proposal,cursor,checkpointId}'
) ELSE ${deadline} END`;
export const taskUnexpired = `coalesce((${taskExpiry})>now(),false)`;
