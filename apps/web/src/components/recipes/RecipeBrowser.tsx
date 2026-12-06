// The Recipes library list: <CollectionView> over the search index, the duplicate-review banner, Add recipe, and the
// card grid. Rendered by /recipes, and beside the open recipe on wide screens (the prototype's list + detail panes).
import * as React from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  applyCollection,
  optionCount,
  recipeIdsInPlan,
  SORT_LABELS,
  splitInPlan,
  tagCounts,
  toSearchParams,
  type CollectionSearch,
} from "@solving-food/core";
import { CollectionView } from "@/components/CollectionView";
import { EmptyState } from "@/components/AppShell";
import { Sheet, SheetClose, SheetContent, SheetTrigger } from "@/components/ui/sheet";
import { useActiveHousehold } from "@/data/households";
import { setFavourite, useHouseholdFacts, useNotes } from "@/data/householdRecipes";
import { useRecipesWithStatus } from "@/data/recipes";
import { useRecipeIndex, useRecipeSearch } from "@/search/useRecipeSearch";
import { useNotify } from "@/components/notifications-context";
import { cn } from "@/lib/utils";
import { RecipeCard } from "./RecipeCard";
import { AddWithGemini } from "./AddWithGemini";
import { usePlanModel } from "@/data/planModel";
import { usePlanItems } from "@/data/plan";
import { DuplicateReviewSheet } from "./DuplicateReview";
import { useCreateMeal } from "@/components/plan/plan-sheet-context";
import { useSuggestions } from "@/data/suggestions";
import { useSettling } from "@/lib/useSettling";
import { RecipeCardSkeleton, SettlingGrid } from "@/components/SettlingGrid";
import { useNutritionSearch } from "@/data/nutrition";

export function RecipeBrowser({
  search,
  selectedId,
  compact,
  reviewOpen,
}: {
  search: CollectionSearch;
  selectedId?: string;
  /** Beside an open recipe: fewer columns. */
  compact?: boolean;
  reviewOpen?: boolean;
}) {
  const navigate = useNavigate();
  const notify = useNotify();
  const hh = useActiveHousehold();
  const summaries = useRecipeIndex();
  const notes = useNotes(hh.id);
  const plan = usePlanModel();
  const suggestions = useSuggestions();
  const factsOf = useHouseholdFacts(hh.id, summaries, plan.supply.loading ? undefined : plan.projected, suggestions.byId);
  const pending = useRecipesWithStatus("pendingDuplicateReview");
  const openCreateMeal = useCreateMeal();
  const all = React.useMemo(() => summaries ?? [], [summaries]);
  const matches = useRecipeSearch(all, notes, search.q ?? "");
  const nut = useNutritionSearch();
  const result = React.useMemo(() => applyCollection(all, nut(search), factsOf, matches), [all, search, factsOf, matches, nut]);
  const tags = React.useMemo(() => tagCounts(all), [all]);
  // R4.43: what's in this period's or the next period's plan goes to "Already in plan" at the bottom.
  const nextItems = usePlanItems(hh.id, plan.upcoming?.id ?? null);
  const inPlanIds = React.useMemo(() => recipeIdsInPlan([...plan.items, ...(nextItems.docs ?? [])].map((i) => i.data)), [plan.items, nextItems.docs]);
  const split = React.useMemo(() => splitInPlan(result.items, inPlanIds), [result.items, inPlanIds]);
  const params = toSearchParams(search);

  const onSearchChange = React.useCallback(
    (next: CollectionSearch, opts?: { replace?: boolean }) => {
      void navigate({
        to: selectedId ? "/recipes/$id" : "/recipes",
        params: selectedId ? { id: selectedId } : undefined,
        search: toSearchParams(next) as never,
        replace: opts?.replace ?? false,
      } as never);
    },
    [navigate, selectedId],
  );

  const setReview = (open: boolean) => {
    void navigate({ to: "/recipes", search: { ...params, ...(open ? { review: 1 } : {}) } as never, replace: true });
  };

  const fav = (id: string, title: string, on: boolean) => {
    setFavourite(hh.id, id, on).catch(() => notify({ kind: "error", message: `Couldn't update favourite for ${title}` }));
  };

  // Re-sorts show skeleton cards instead of re-flowing live ones (M7): while a score sort waits for its first scores,
  // and briefly whenever the order changes (sort, filters, or new scores), but not while typing a search.
  const scoreSort = (!search.sort && !search.q) || search.sort === "expiry";
  const resorting = useSettling(summaries ? result.items.map((r) => r.id).join(",") : "", {
    waiting: !!summaries && scoreSort && suggestions.ranked === null,
    quietKey: search.q ?? "",
  });

  const pendingCount = pending.docs?.length ?? 0;
  const gridClass = cn(
    "m-0 grid list-none gap-x-3 gap-y-3.5 p-0",
    compact ? "grid-cols-2 xl:grid-cols-[repeat(auto-fill,minmax(13.75rem,1fr))]" : "grid-cols-2 md:grid-cols-[repeat(auto-fill,minmax(13.75rem,1fr))]",
  );
  const card = (r: (typeof result.items)[number]) => (
    <li key={r.id} className="min-w-0" data-card-id={r.id}>
      <RecipeCard recipe={r} facts={factsOf(r.id)} selected={r.id === selectedId} search={params} onFavourite={(on) => fav(r.id, r.title, on)} onPlan={openCreateMeal ? () => openCreateMeal({ recipeIds: [r.id] }) : undefined} />
    </li>
  );
  const sortLabel = SORT_LABELS[search.sort ?? "suggested"].toLowerCase();

  return (
    <CollectionView
      search={search}
      onSearchChange={onSearchChange}
      placeholder="Search recipes, ingredients, tags…"
      noun="recipes"
      countFor={(s) => applyCollection(all, s, factsOf, s.q === search.q ? matches : null).items.length}
      optionCount={(key, value) => optionCount(all, search, factsOf, matches, key, value)}
      tags={tags}
      header={
        <div className="grid grid-cols-2 overflow-hidden rounded-ui border-2 border-line bg-base md:hidden" role="navigation" aria-label="Library">
          <Link to="/recipes" aria-current="page" className="flex min-h-11 items-center justify-center bg-acc text-[0.8125rem] font-extrabold text-onc no-underline">
            Recipes
          </Link>
          <Link to="/meals" className="flex min-h-11 items-center justify-center text-[0.8125rem] font-extrabold text-ink no-underline">
            Meals
          </Link>
        </div>
      }
    >
      {pendingCount > 0 ? (
        <button
          type="button"
          data-testid="duplicate-banner"
          onClick={() => setReview(true)}
          className="flex max-w-[60rem] cursor-pointer items-center gap-2.5 rounded-ui border-2 border-dashed border-line bg-base px-3 py-[0.5625rem] text-left text-[0.8125rem] font-bold text-ink"
        >
          <span className="rounded border-2 border-line bg-yellow px-1.5 py-0.5 tabular-nums text-[0.625rem] font-extrabold text-onc">{pendingCount}</span>
          <span className="flex-1">
            {pendingCount === 1 ? "Possible duplicate from the drop folder. Review it." : `${pendingCount} possible duplicates from the drop folder. Review them.`}
          </span>
          <span aria-hidden className="font-extrabold">
            →
          </span>
        </button>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-col gap-[0.1875rem]">
          <h1 className="m-0 font-display text-[1.75rem] leading-none font-extrabold md:text-[2.25rem]">Recipes</h1>
          <span className="tabular-nums text-[0.65625rem] font-bold" data-testid="recipe-count">
            {summaries ? `${result.items.length} of ${result.total} · ${sortLabel}` : "Loading…"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/recipes/trash"
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-ui px-1 text-[0.8125rem] font-extrabold text-ink underline underline-offset-2"
          >
            Trash
          </Link>
          <AddRecipeSheet />
        </div>
      </div>

      {summaries && result.total === 0 ? (
        <EmptyState>
          No recipes yet.{" "}
          <Link to="/recipes/new" className="underline">
            Add one
          </Link>{" "}
          or{" "}
          <Link to="/drop" className="underline">
            drop .cook files
          </Link>
          .
        </EmptyState>
      ) : summaries && result.items.length === 0 ? (
        <EmptyState>
          No recipes match.{" "}
          <button type="button" className="cursor-pointer bg-transparent font-bold text-ink underline" onClick={() => onSearchChange({})}>
            Clear search and filters
          </button>
        </EmptyState>
      ) : (
        <>
          {split.rest.length || !split.inPlan.length ? (
            <SettlingGrid busy={resorting} label="Recipes" count={split.rest.length || 6} skeleton={<RecipeCardSkeleton />} className={gridClass}>
              {split.rest.map(card)}
            </SettlingGrid>
          ) : null}
          {split.inPlan.length ? (
            <section aria-labelledby="in-plan-h" className="flex flex-col gap-2.5" data-testid="already-in-plan">
              <div className="flex flex-wrap items-baseline justify-between gap-2 border-t-2 border-line pt-3">
                <h2 id="in-plan-h" className="m-0 font-display text-[1.1875rem] font-extrabold">
                  Already in plan
                </h2>
                <span className="tabular-nums text-[0.65625rem] font-bold text-sub">This period or the next · {split.inPlan.length}</span>
              </div>
              <SettlingGrid busy={resorting} label="Already in plan" count={split.inPlan.length} skeleton={<RecipeCardSkeleton />} className={gridClass}>
                {split.inPlan.map(card)}
              </SettlingGrid>
            </section>
          ) : null}
        </>
      )}
      <DuplicateReviewSheet open={!!reviewOpen} onOpenChange={setReview} />
    </CollectionView>
  );
}

/** Add recipe (R4.37): Gemini from a link or a photo, by hand, or a .cook file from the Claude skill. */
function AddRecipeSheet() {
  const [open, setOpen] = React.useState(false);
  const navigate = useNavigate();
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger className="min-h-11 cursor-pointer rounded-ui border-2 border-line bg-base px-3 py-2.5 text-[0.8125rem] font-extrabold text-ink shadow-[3px_3px_0_var(--line)]">
        + Add recipe
      </SheetTrigger>
      <SheetContent title="Add recipe">
        <AddWithGemini
          onAdded={(r) => {
            setOpen(false);
            void navigate({ to: "/recipes/$id", params: { id: r.recipeId } });
          }}
        />
        <span className="tabular-nums text-[0.625rem] font-bold tracking-[0.045rem]">Or</span>
        <SheetClose asChild>
          <Link to="/recipes/new" className="flex items-center justify-between rounded-ui border-bw bg-base p-3.5 text-ink no-underline shadow-hard">
            <span className="flex flex-col gap-1">
              <span className="text-lg font-extrabold">Manual entry</span>
              <span className="text-xs font-semibold text-sub">Title, ingredients, steps, photo. Every edit is versioned.</span>
            </span>
            <span aria-hidden className="text-lg font-extrabold">
              →
            </span>
          </Link>
        </SheetClose>
        <SheetClose asChild>
          <Link to="/drop" className="flex items-center justify-between rounded-ui border-bw bg-base p-3.5 text-ink no-underline shadow-hard">
            <span className="flex flex-col gap-1">
              <span className="text-lg font-extrabold">Drop a .cook file</span>
              <span className="text-xs font-semibold text-sub">
                From your own AI with the Solving Food skill: paste it a recipe link and say &ldquo;add this recipe&rdquo;. It writes the file; drop it here and we
                import it.
              </span>
            </span>
            <span aria-hidden className="text-lg font-extrabold">
              →
            </span>
          </Link>
        </SheetClose>
        <p className="m-0 text-xs font-semibold text-sub">The library is shared. Anyone can edit; every edit is versioned.</p>
      </SheetContent>
    </Sheet>
  );
}
