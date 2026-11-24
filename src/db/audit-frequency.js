const AUDIT_FREQUENCY_SQL = `WITH room AS (
  SELECT id FROM rooms WHERE id = $1 AND deleted_at IS NULL
), messages AS MATERIALIZED (
  SELECT CASE WHEN sender_uid COLLATE "C" ~ '^[0-9]*[1-9][0-9]*$'
              THEN sender_uid COLLATE "C" END AS sender_uid,
         content COLLATE "C" AS content, occurred_at
  FROM danmu_messages
  WHERE room_id = $1 AND occurred_at > $2 AND occurred_at <= $3
    AND EXISTS (SELECT 1 FROM room)
), users AS (
  SELECT sender_uid, count(*) AS count,
         to_char(max(occurred_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_occurred_at
  FROM messages WHERE sender_uid IS NOT NULL
  GROUP BY sender_uid HAVING count(*) >= $4
  ORDER BY count DESC, sender_uid COLLATE "C" ASC LIMIT $5
), contents AS (
  SELECT content, count(*) AS count, count(DISTINCT sender_uid) AS unique_sender_count,
         to_char(max(occurred_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_occurred_at
  FROM messages
  GROUP BY content HAVING count(*) >= $4
  ORDER BY count DESC, content COLLATE "C" ASC LIMIT $5
)
SELECT (SELECT count(*) FROM messages) AS total_messages,
       COALESCE((SELECT jsonb_agg(users ORDER BY count DESC, sender_uid COLLATE "C" ASC) FROM users), '[]') AS users,
       COALESCE((SELECT jsonb_agg(contents ORDER BY count DESC, content COLLATE "C" ASC) FROM contents), '[]') AS contents
FROM room`

async function auditFrequency(database, { roomId, start, end, threshold, limit }) {
  const client = await database.pool.connect()
  let cleanupError
  try {
    await client.query('BEGIN READ ONLY')
    await client.query("SET LOCAL statement_timeout = '1500ms'")
    const { rows } = await client.query(AUDIT_FREQUENCY_SQL, [roomId, start, end, threshold, limit + 1])
    await client.query('COMMIT')
    if (!rows.length) return null
    const { total_messages, users, contents } = rows[0]
    return {
      total_messages: Number(total_messages),
      users_truncated: users.length > limit,
      contents_truncated: contents.length > limit,
      high_frequency_users: users.slice(0, limit),
      high_frequency_contents: contents.slice(0, limit)
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(rollbackError => { cleanupError = rollbackError })
    throw error
  } finally {
    client.release(cleanupError)
  }
}

module.exports = { AUDIT_FREQUENCY_SQL, auditFrequency }
