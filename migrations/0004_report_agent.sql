-- Which agent was observed or claimed (issue #224), as JSON from src/agent-identity.js. NULL for most runs.
ALTER TABLE reports ADD COLUMN agent TEXT;
