ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS temperature       numeric(3,2) NOT NULL DEFAULT 0.70,
  ADD COLUMN IF NOT EXISTS reasoning_mode    text         NOT NULL DEFAULT 'medium';

ALTER TABLE ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_reasoning_mode_check;

ALTER TABLE ai_configs
  ADD CONSTRAINT ai_configs_reasoning_mode_check
  CHECK (reasoning_mode IN ('low', 'medium', 'high'));

ALTER TABLE ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_temperature_check;

ALTER TABLE ai_configs
  ADD CONSTRAINT ai_configs_temperature_check
  CHECK (temperature >= 0.0 AND temperature <= 1.0);
