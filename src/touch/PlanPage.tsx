import { DateJump } from "../DateJump";
import { addDays, dateKey, quantity, weekStart } from "../domain";
import { Plus, ShoppingBasket, Users } from "lucide-react";
import { readableDate } from "../format";
import { MealCard } from "../MealCard";
import { Photo } from "../Photo";
import type { Hearth } from "../App";

/** iPad and iPhone meal plan page. */
export function PlanPage({ hearth }: { hearth: Hearth }) {
  const {
    addMeal,
    busy,
    deleteMeal,
    jumpToDate,
    loadEarlierPlanWeek,
    loadLaterPlanWeek,
    mealsOn,
    navigate,
    planEnd,
    planStart,
    planToolbar,
    planWindow,
    selectedPlanDate,
    setModal,
    week,
  } = hearth;

  return (
    <>
      <div className="section-toolbar plan-toolbar" ref={planToolbar}>
        <div className="week-navigation">
          <DateJump
            date={selectedPlanDate && weekStart(selectedPlanDate) === week ? selectedPlanDate : week}
            onSelect={jumpToDate}
          />
        </div>
        <button className="text-button shop-week" onClick={() => navigate("shopping")}>
          <ShoppingBasket size={17} />
          <span>Shopping list</span>
        </button>
      </div>
      <div className="plan-timeline">
        <button ref={planStart} className="text-button plan-more" onClick={loadEarlierPlanWeek}>
          Show earlier weeks
        </button>
        {Array.from({ length: planWindow.before + planWindow.count }, (_, weekIndex) => {
          const planWeek = addDays(week, (weekIndex - planWindow.before) * 7);

          return (
            <section className="plan-week" key={planWeek} aria-label={`Week of ${readableDate(planWeek)}`}>
              <h2 className="plan-week-heading">
                {readableDate(planWeek, { month: "short", day: "numeric" })}
                {planWeek.slice(0, 4) !== addDays(planWeek, 6).slice(0, 4) && (
                  <span>, {planWeek.slice(0, 4)}</span>
                )}
                {" – "}
                {readableDate(addDays(planWeek, 6), { month: "short", day: "numeric" })}
                <span>, {addDays(planWeek, 6).slice(0, 4)}</span>
              </h2>
              <div className="calendar">
                {Array.from({ length: 7 }, (_, index) => {
                  const day = addDays(planWeek, index);

                  const meals = mealsOn(day);

                  const today = day === dateKey(new Date());

                  return (
                    <section
                      className={`day ${today ? "is-today" : ""}`}
                      key={day}
                      id={`plan-${day}`}
                      tabIndex={-1}
                      aria-label={readableDate(day, {
                        weekday: "long",
                        month: "long",
                        day: "numeric",
                      })}
                    >
                      <div className="day-heading">
                        <span>{readableDate(day, { weekday: "short" })}</span>
                        <span className="day-number">{Number(day.slice(-2))}</span>
                        {today && <small>Today</small>}
                        <button
                          className="add-day"
                          aria-label={`Add meal for ${readableDate(day)}`}
                          onClick={() => addMeal(day)}
                        >
                          <Plus size={17} />
                        </button>
                      </div>
                      <div className="day-meals">
                        {meals.map((meal) => {
                          const recipe = meal.recipe;

                          if (meal.recipeId !== null && !recipe) return null;

                          return (
                            <MealCard
                              key={meal.id}
                              title={recipe?.title ?? meal.note}
                              noteOnly={!recipe}
                              busy={busy}
                              open={() =>
                                setModal(recipe ? { kind: "recipe", recipe, meal } : { kind: "meal", meal })
                              }
                              edit={() =>
                                setModal(recipe ? { kind: "editor", recipe, meal } : { kind: "meal", meal })
                              }
                              remove={() => void deleteMeal(meal, false)}
                            >
                              {recipe && (
                                <div className="meal-photo">
                                  {/* A day column of the wide week grid, else a card's 112 px strip. */}
                                  <Photo recipe={recipe} sizes="(min-width: 1401px) 260px, 180px" />
                                  <span className="meal-slot">{meal.slot}</span>
                                </div>
                              )}
                              <div className="meal-content">
                                {!recipe && <p className="meal-meta">{meal.slot} · Note</p>}
                                <h3>{recipe ? recipe.title : meal.note}</h3>
                                {recipe && (
                                  <div className="meal-meta">
                                    <Users size={12} /> {quantity(recipe.servings * meal.scale)} servings{" "}
                                    {meal.scale !== 1 && <span>{quantity(meal.scale)}×</span>}
                                  </div>
                                )}
                              </div>
                              {recipe && meal.note && <p className="meal-note">{meal.note}</p>}
                            </MealCard>
                          );
                        })}
                        {meals.length === 0 && (
                          <div className="open-day">
                            <p>No meals planned</p>
                          </div>
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            </section>
          );
        })}
        <button ref={planEnd} className="text-button plan-more" onClick={loadLaterPlanWeek}>
          Show more weeks
        </button>
      </div>
    </>
  );
}
