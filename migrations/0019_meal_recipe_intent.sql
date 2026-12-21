-- A full save rotates the revision itself. Relinking may deliberately supply the
-- same private copy byte for byte. Only legacy writers need us to infer capture
-- from a changed source and unchanged recipe.
DROP TRIGGER meals_snapshot_update;
CREATE TRIGGER meals_snapshot_update AFTER UPDATE OF recipeId,recipe ON meals
WHEN (NEW.recipeId IS NOT NULL AND (NEW.recipe IS NULL
    OR (NEW.recipeId IS NOT OLD.recipeId AND NEW.recipe IS OLD.recipe AND NEW.revision IS OLD.revision)))
  OR (NEW.recipeId IS NULL AND OLD.recipeId IS NOT NULL
    AND NEW.recipe IS OLD.recipe AND NEW.revision IS OLD.revision
    AND EXISTS (SELECT 1 FROM recipes WHERE id=OLD.recipeId))
BEGIN
  UPDATE meals SET recipe=(SELECT json_object(
    'id',id,'title',title,'description',description,'servings',servings,
    'minutes',minutes,'category',category,'photo',photo,'source',source,'rating',rating,
    'ingredients',json(ingredients),'instructions',json(instructions)
  ) FROM recipes WHERE id=NEW.recipeId),revision=lower(hex(randomblob(16))) WHERE id=NEW.id;
END;
