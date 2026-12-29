-- A one-way code for a visit flagged as an agent, from src/agent-recognition.js. NULL for every other run.
ALTER TABLE reports ADD COLUMN agent_code TEXT;
CREATE INDEX IF NOT EXISTS reports_agent_code ON reports (agent_code) WHERE agent_code IS NOT NULL;
