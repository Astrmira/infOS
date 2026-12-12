-- 普通追加已有消息计数和时间。单独记录会让旧分页失效的历史改写，不影响设置继承。
ALTER TABLE threads ADD COLUMN history_revision INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TRIGGER conversation_message_update AFTER UPDATE OF content, revision, status, metadata_json ON thread_messages
BEGIN
  UPDATE threads SET history_revision = history_revision + 1 WHERE id = NEW.thread_id;
END;
--> statement-breakpoint
CREATE TRIGGER conversation_message_delete AFTER DELETE ON thread_messages
BEGIN
  UPDATE threads SET history_revision = history_revision + 1 WHERE id = OLD.thread_id;
END;
--> statement-breakpoint
-- 已结算执行可独立于消息显示，撤下过程记录只修改执行元数据。
CREATE TRIGGER conversation_record_update AFTER UPDATE OF status, metadata_json ON conversation_executions
WHEN OLD.status <> 'running' OR (NEW.status <> 'running' AND NOT EXISTS (
  SELECT 1 FROM thread_messages WHERE execution_id = NEW.id AND role = 'assistant' AND status = 'active'
))
BEGIN
  UPDATE threads SET history_revision = history_revision + 1 WHERE id = NEW.thread_id;
END;
--> statement-breakpoint
-- 每次执行各自保留来源，某一次执行失效时不影响其他执行消费的同一修订。
CREATE TABLE conversation_consumed_inputs (
  execution_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (execution_id, message_id, revision)
);
--> statement-breakpoint
CREATE INDEX idx_consumed_input_source ON conversation_consumed_inputs(message_id, revision, execution_id);
--> statement-breakpoint
INSERT INTO conversation_consumed_inputs (execution_id, message_id, revision)
SELECT DISTINCT e.id, json_extract(s.value, '$.messageId'), json_extract(s.value, '$.revision')
FROM conversation_executions AS e, json_each(e.input_sources_json) AS s
WHERE e.status IN ('completed', 'waiting');
--> statement-breakpoint
-- 逻辑导入会重映射执行和消息编号，直接从导入后的执行重建索引。
CREATE TRIGGER conversation_record_insert AFTER INSERT ON conversation_executions
WHEN NEW.status <> 'running'
BEGIN
  UPDATE threads SET history_revision = history_revision + 1 WHERE id = NEW.thread_id;
  INSERT INTO conversation_consumed_inputs (execution_id, message_id, revision)
  SELECT DISTINCT NEW.id, json_extract(value, '$.messageId'), json_extract(value, '$.revision')
  FROM json_each(NEW.input_sources_json) WHERE NEW.status IN ('completed', 'waiting');
END;
--> statement-breakpoint
CREATE TRIGGER conversation_consumption_update AFTER UPDATE OF status, input_sources_json ON conversation_executions
WHEN OLD.status IN ('completed', 'waiting') OR NEW.status IN ('completed', 'waiting')
BEGIN
  DELETE FROM conversation_consumed_inputs WHERE execution_id = OLD.id;
  INSERT INTO conversation_consumed_inputs (execution_id, message_id, revision)
  SELECT DISTINCT NEW.id, json_extract(value, '$.messageId'), json_extract(value, '$.revision')
  FROM json_each(NEW.input_sources_json) WHERE NEW.status IN ('completed', 'waiting');
END;
--> statement-breakpoint
CREATE TRIGGER conversation_record_delete AFTER DELETE ON conversation_executions
BEGIN
  DELETE FROM conversation_consumed_inputs WHERE execution_id = OLD.id;
  UPDATE threads SET history_revision = history_revision + 1 WHERE id = OLD.thread_id;
END;
