import assert from "node:assert/strict";
import { Schema } from "effect";
import { addDays, HouseholdSchema, type CalendarDate } from "../src/domain.ts";
import { CookingDaySchema } from "../src/cooking-contract.ts";

// The weekend of the cooking agenda's build plan as disposable fixtures: five dishes on a Saturday and one
// on the Sunday after it. Offsets are minutes before the dish's serving time; a dish's steps run in order.

const zone = "America/New_York";

const slots = ["Breakfast", "Lunch", "Dinner"] as const;

/** Serving targets of the fixture weekend, in minutes after local midnight. */
export const serveAt = { Breakfast: 510, Lunch: 750, Dinner: 1110 } as const;

type Step = readonly [offset: number, title: string, detail: string, timer: number, source: number[], ovenF?: number];

type Prep = readonly [daysAhead: 0 | 1 | 2 | 3, title: string, detail: string, neededBy: number];

type Dish = {
  readonly key: string;
  readonly title: string;
  readonly slot: (typeof slots)[number];
  readonly day: 0 | 1;
  readonly scale: number;
  readonly instructions: number;
  readonly steps: readonly Step[];
  readonly prep: readonly Prep[];
};

const dishes: readonly Dish[] = [
  {
    key: "casserole",
    title: "Cheesy Breakfast Egg and Polenta Casserole",
    slot: "Breakfast",
    day: 0,
    scale: 1,
    instructions: 3,
    steps: [
      [40, "Heat the oven to 400°F", "Butter a 9 × 13-inch pan. Set the oven rack in the center and boil 4 cups of water.", 0, [1, 2], 400],
      [30, "Whisk the polenta", "Whisk in 1 cup quick polenta and ½ tsp salt. Stir continuously for about 3 minutes, until it pulls away. Stir in 1 cup milk, 2 tbsp butter and ½ cup shredded cheese.", 3, [2]],
      [25, "Nestle the eggs and bake", "Spread the polenta in the pan, add greens if desired and make 8 wells. Crack an egg into each, top with ½ cup Parmesan and bake 10–15 minutes. Check at 10.", 10, [3], 400],
      [10, "Rest the casserole", "When the eggs are set to your liking, take the pan out. Rest 5 minutes, then finish with pepper and basil.", 5, [3]],
    ],
    prep: [],
  },
  {
    key: "soup",
    title: "Vegetarian Tortilla Soup",
    slot: "Lunch",
    day: 0,
    scale: 1,
    instructions: 4,
    steps: [
      [95, "Soften the aromatics", "Heat 2 tbsp oil over medium. Season and soften 1 chopped onion, 4 garlic cloves and 1 jalapeño for 5–8 minutes.", 5, [1]],
      [85, "Toast the spices and add tomatoes", "Toast 1½ tsp chile powder for 1–2 minutes. Add 2 chopped chipotles and a drained, crushed 28 oz can of tomatoes. Season and cook until caramelizing.", 0, [1]],
      [75, "Simmer the soup", "Add 4 cups vegetable broth, 2 cups corn and 2 cups water. Bring to a simmer, reduce to low and taste after 15–20 minutes.", 15, [2]],
      [57, "Taste the broth and keep hot", "Once the broth tastes rich, keep the soup hot. Leave the tortilla strips out until just before serving.", 0, [2]],
      [19, "Fry the tortilla strips", "Heat 2 cups oil to 375°F. Cut 8 corn tortillas into ¼-inch strips. Fry in batches, 2–3 minutes each. Drain on paper towels and salt.", 2, [3]],
      [6, "Soften the strips and garnish", "Stir three quarters of the strips into the soup for a few minutes. Divide into bowls and top with avocado, cheese, crema, cilantro, onion and remaining strips. Serve lime alongside.", 0, [4]],
    ],
    prep: [
      [2, "Portion the soup spices", "Measure 1½ tsp chile powder into a small sealed container. Keep it separate from the chipotles.", 1],
      [0, "Cut the tortilla strips", "Cut 8 small corn tortillas into ¼-inch strips. Keep covered until frying.", 4],
    ],
  },
  {
    key: "albondigas",
    title: "Albóndigas en Salsa",
    slot: "Lunch",
    day: 0,
    scale: 1,
    instructions: 4,
    steps: [
      [70, "Soften the salsa vegetables", "Simmer 2 guajillos, 2 tomatoes, ½ onion and 5 garlic cloves in 8 cups chicken stock until soft, about 10 minutes.", 10, [1]],
      [60, "Blend the salsa and reserve the broth", "Lift out the vegetables. Blend with ¼ cup stock, ½ tsp dried oregano and ¼ tsp cumin. Salt to taste. Leave remaining stock in the Dutch oven.", 0, [1]],
      [34, "Roll the meatballs", "Mix 1 lb each ground pork and beef, ¼ cup uncooked rice, ½ chopped onion, 4 garlic cloves, ¼ cup each fresh oregano and mint, 1 tbsp kosher salt and 2 tsp pepper. Roll 2 tbsp per meatball.", 0, [2]],
      [23, "Simmer the meatballs", "Lower the meatballs into the reserved broth. Cover and simmer gently for about 15 minutes. Check that the rice is tender and the meatballs are cooked through.", 15, [3]],
      [8, "Check the rice and meatballs", "Check that the meatballs are cooked through and the rice is tender before serving. Continue simmering if needed.", 0, [3]],
      [3, "Finish with salsa and Cotija", "Ladle meatballs with broth into bowls. Spoon over the salsa. Finish with Cotija, chopped cilantro and lime wedges.", 0, [4]],
    ],
    prep: [],
  },
  {
    key: "gougeres",
    title: "Classic Gougères",
    slot: "Lunch",
    day: 0,
    scale: 1,
    instructions: 4,
    steps: [
      [55, "Heat the oven and make the dough", "Heat oven to 425°F and line two trays. Boil 1 cup water, 4 tbsp butter, ½ tsp salt and ⅛ tsp cayenne. Stir in 1 cup bread flour for 1–2 minutes until dough pulls away.", 0, [1, 2], 425],
      [50, "Beat in eggs and Gruyère", "Beat dough for 30 seconds to cool. Mix in 4 eggs one at a time, then 5 oz shredded Gruyère.", 0, [3]],
      [45, "Pipe and top with Parmesan", "Pipe or spoon 2 tsp mounds an inch apart on the two trays. Sprinkle with ⅓ cup Parmesan.", 0, [4]],
      [35, "Bake at 425°F", "Put both trays into the hot oven. Bake for 15 minutes before lowering the temperature. Leave the puffs inside when you turn it down.", 15, [4], 425],
      [20, "Lower the oven to 350°F", "Continue baking for 10–15 minutes. Check at 10 minutes for golden puffs that are cooked through.", 10, [4], 350],
      [10, "Check the gougères", "Remove when golden and cooked through. Give them up to 5 more minutes if needed. Cool briefly and serve promptly.", 0, [4]],
    ],
    prep: [
      [3, "Measure the bread flour", "Set aside 1 cup (136 g) of bread flour in a labeled, closed container for the gougères.", 0],
      [1, "Grate the cheeses", "Grate 5 oz Gruyère and ⅓ cup Parmesan. Refrigerate separately, covered. The Parmesan goes on top.", 1],
    ],
  },
  {
    key: "pie",
    title: "Leek and Mushroom Cottage Pie",
    slot: "Dinner",
    day: 0,
    scale: 1.5,
    instructions: 6,
    steps: [
      [90, "Heat the oven and prep vegetables", "Heat oven to 350°F. Dice 1 onion, slice 4 leeks and prep 1 lb mushrooms plus ½ lb shiitake caps. Peel and cut 3 lb potatoes into 2-inch pieces.", 0, [1, 2, 3, 4, 5], 350],
      [75, "Boil the potatoes", "Boil the potatoes in salted water until very soft, about 15 minutes. Start the timer once the water boils.", 15, [5]],
      [74, "Soften the onion", "Melt 2 tbsp butter over medium-high heat. Season and cook the onion for 5–7 minutes, stirring occasionally.", 5, [1]],
      [68, "Stir in the leeks", "Salt lightly and stir for about 5 minutes until tender but green. Turn off the heat.", 5, [2]],
      [63, "Brown the mushrooms", "In another skillet, heat 2 tbsp olive oil over medium-high. Brown mushrooms in batches for 2–3 minutes. Season, then stir in thyme, garlic and parsley off heat.", 0, [3]],
      [60, "Drain and mash", "Drain soft potatoes. Mash with 4 tbsp butter, beat in ½ cup heavy cream and season.", 0, [5]],
      [55, "Thicken the filling", "Combine mushrooms and leeks. Simmer with 2 tbsp optional white miso and 2 cups milk. Stir in 2 tbsp cornstarch dissolved in 2 tbsp cold water. Simmer 2 minutes, then transfer to a 9 × 13-inch dish.", 2, [4]],
      [50, "Spread the mash and add crumbs", "Cover the filling evenly with mash. Top with 1 cup coarse bread crumbs and dot with 2 tbsp butter.", 0, [6]],
      [45, "Bake the cottage pie", "Bake at 350°F for 45 minutes. Look for bubbling edges and a nicely browned top.", 45, [6], 350],
      [0, "Check the top and serve", "Take the pie out when bubbling and browned. Allow more time if needed.", 0, [6]],
    ],
    prep: [[0, "Clean the leeks", "Split 4 leeks, wash between the layers and dry. Refrigerate covered until you prepare the filling.", 0]],
  },
  {
    key: "salmon",
    title: "One-Pot Salmon and Dill Rice With Peas",
    slot: "Dinner",
    day: 1,
    scale: 1,
    instructions: 5,
    steps: [
      [30, "Bring the rice to a boil", "Combine 1½ cups rinsed, drained basmati rice and 2¼ cups water in a large Dutch oven. Bring to a boil over high heat.", 0, [1]],
      [25, "Cover and cook on low", "Reduce heat to low and cover. Cook for 10 minutes. The rice will finish cooking with the salmon.", 10, [1]],
      [24, "Season the salmon", "Lightly crush 2 tsp coriander seeds. Rub 1½ lb cubed salmon with 1 tbsp olive oil. Season with salt, pepper and coriander.", 0, [2]],
      [15, "Add peas and salmon", "Spread ½ cup frozen peas over the rice. Arrange salmon on top, cover and cook 8–10 minutes. Check at 8.", 8, [3]],
      [14, "Mix the cucumber yogurt", "Mix ¾ cup plain Greek yogurt with ¼ cup finely chopped Persian cucumber, ¼ tsp grated garlic if desired and 2 tbsp water. Season with salt and pepper.", 0, [4]],
      [7, "Check the fish and rice", "Check for medium salmon and tender rice. Cook up to 2 minutes more as needed.", 0, [3]],
      [5, "Fluff with dill and plate", "Divide the salmon among 4 plates. Stir ½ cup chopped dill into the rice, salt and fluff with a fork. Serve with the yogurt sauce and optional lemon wedges.", 0, [5]],
    ],
    prep: [
      [3, "Measure the rice", "Set aside 1½ cups dry basmati rice. Rinse and drain just before cooking.", 0],
      [0, "Measure the coriander", "Set aside 2 tsp whole coriander seeds. Crush them just before seasoning the fish.", 2],
    ],
  },
];

const decodeHousehold = Schema.decodeUnknownSync(HouseholdSchema);

const decodeDay = Schema.decodeUnknownSync(Schema.Struct({ day: Schema.NullOr(CookingDaySchema) }));

/** A seeded weekend: its dates, and how to read it, act on it and remove its meals and recipes again. */
export type CookingFixture = Awaited<ReturnType<typeof seedCookingWeekend>>;

/**
 * Plans the build plan's weekend on a local Worker and saves both agendas. `midLunch` checks off what the
 * approved prototype opens with: breakfast, the first lunch steps and three prep tasks.
 * Only a local URL is accepted, and the Saturday is the first one from `from` whose weekend is unused.
 */
export async function seedCookingWeekend(root: string, options: { from?: CalendarDate; midLunch?: boolean } = {}) {
  assert(["localhost", "127.0.0.1"].includes(new URL(root).hostname), "Disposable local data only");
  const run = crypto.randomUUID().slice(0, 8);

  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`${root}/api/${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? null : JSON.stringify(body),
    });

    const text = await response.text();
    assert(response.ok, `${method} ${path}: HTTP ${response.status} ${text.slice(0, 300)}`);

    return JSON.parse(text) as unknown;
  };

  const household = async () => decodeHousehold(await call("household"));
  const day = async (date: string) => decodeDay(await call(`cooking-days/${date}`)).day;

  // A date keeps its agenda once it has one, so a rerun moves on to the next free weekend.
  let saturday = options.from ?? ("2026-12-12" as CalendarDate);

  for (;;) {
    const sunday = addDays(saturday, 1);
    const meals = (await household()).meals;

    if (!meals.some((meal) => meal.date === saturday || meal.date === sunday) && !(await day(saturday)) && !(await day(sunday)))
      break;
    saturday = addDays(saturday, 7);
  }

  const dates = [saturday, addDays(saturday, 1)] as const;
  const mealId = (dish: Dish) => `cook-${run}-${dish.key}`;
  const taskId = (dish: Dish, index: number) => `${dish.key}-${index + 1}`;
  const prepId = (dish: Dish, index: number) => `${dish.key}-prep-${index + 1}`;

  for (const dish of dishes) {
    const recipe = {
      id: `cook-recipe-${run}-${dish.key}`,
      title: dish.title,
      description: "Disposable cooking agenda fixture",
      servings: 4,
      // Recipe totals are not trusted for scheduling: the casserole really records one minute.
      minutes: 1,
      category: "",
      photo: "",
      source: "",
      ingredients: [{ name: `${dish.key} fixture ingredient`, quantity: 1, unit: "cup" }],
      instructions: Array.from({ length: dish.instructions }, (_, index) => `${dish.title}, source step ${index + 1}.`),
    };

    await call("recipes", "PUT", { ...recipe, expectedRevision: null });
    await call("meals", "PUT", {
      id: mealId(dish),
      recipeId: recipe.id,
      date: dates[dish.day],
      slot: dish.slot,
      scale: dish.scale,
      note: dish.key === "albondigas" ? "Keep a few meatballs plain for the kids." : "",
      expectedRevision: null,
    });
  }

  const planned = (await household()).meals;

  for (const which of [0, 1] as const) {
    const todays = dishes.filter((dish) => dish.day === which);

    await call(`cooking-days/${dates[which]}`, "PUT", {
      requestId: crypto.randomUUID(),
      expectedRevision: null,
      draft: {
        timeZone: zone,
        groups: slots
          .filter((slot) => todays.some((dish) => dish.slot === slot))
          .map((slot) => ({ id: slot.toLowerCase(), label: slot, serveAt: serveAt[slot] })),
        dishes: todays.map((dish) => ({
          mealId: mealId(dish),
          revision: planned.find((meal) => meal.id === mealId(dish))?.revision ?? "",
          title: dish.title,
          groupId: dish.slot.toLowerCase(),
        })),
        tasks: todays.flatMap((dish) => [
          ...dish.prep.map(([daysAhead, title, detail, neededBy], index) => ({
            kind: "prep",
            id: prepId(dish, index),
            mealId: mealId(dish),
            title,
            detail,
            steps: [],
            quantities: [],
            daysAhead,
            neededBy: taskId(dish, neededBy),
          })),
          ...dish.steps.map(([offset, title, detail, timer, source, ovenF], index) => ({
            kind: "step",
            id: taskId(dish, index),
            mealId: mealId(dish),
            title,
            detail,
            steps: source,
            quantities: [],
            // Each step lasts until the dish's next one, which reproduces the offsets from the serving time.
            minutes: offset - (dish.steps[index + 1]?.[0] ?? 0),
            after: index ? [taskId(dish, index - 1)] : [],
            attention: timer ? "passive" : "hands-on",
            ovenF: ovenF ?? null,
            timerMinutes: timer || null,
          })),
        ]),
      },
    });
  }

  const act = (date: string, id: string, action: unknown) =>
    call(`cooking-days/${date}/tasks/${encodeURIComponent(id)}`, "POST", { requestId: crypto.randomUUID(), action });

  if (options.midLunch) {
    const [casserole, soup, albondigas, gougeres] = dishes;

    const done = [
      ...casserole.steps.map((_, index) => taskId(casserole, index)),
      ...[0, 1, 2, 3].map((index) => taskId(soup, index)),
      ...[0, 1].map((index) => taskId(albondigas, index)),
      ...[0, 1, 2].map((index) => taskId(gougeres, index)),
      prepId(gougeres, 0),
      prepId(soup, 0),
      prepId(gougeres, 1),
    ];

    for (const id of done) await act(saturday, id, { type: "complete" });
  }

  return {
    saturday,
    sunday: dates[1],
    /** Task IDs the checks refer to by name. */
    ids: {
      bake: "gougeres-4",
      roll: "albondigas-3",
      simmer: "albondigas-4",
      lowerOven: "gougeres-5",
      fry: "soup-5",
      strips: "soup-prep-2",
      flour: "gougeres-prep-1",
      rice: "salmon-1",
      cover: "salmon-2",
      peas: "salmon-4",
      checkFish: "salmon-6",
    },
    mealId: (key: string) => `cook-${run}-${key}`,
    recipeId: (key: string) => `cook-recipe-${run}-${key}`,
    day,
    act,
    call,
    household,
    /** Removes the weekend's meals and recipes; the saved agendas stay and report their dishes as removed. */
    async remove() {
      const state = await household();

      for (const [resource, list] of [["meals", state.meals], ["recipes", state.recipes]] as const)
        for (const item of list)
          if (item.id.startsWith(`cook-${run}-`) || item.id.startsWith(`cook-recipe-${run}-`))
            await call(`${resource}/${encodeURIComponent(item.id)}`, "DELETE", { expectedRevision: item.revision ?? null });
    },
  };
}
