import { Context, Effect, Layer, Option, Queue, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { HtmlSubscription } from "effect/ui/html";

const storageKey = "hearth-kitchen-timers-v1";

const Timer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  startedAt: Schema.Number,
  endsAt: Schema.Number,
});

const TimersList = Schema.Array(Timer);

const decodeTimers = Schema.decodeOption(Schema.fromJsonString(TimersList));

const Model = Schema.Struct({
  timers: TimersList,
  now: Schema.Number,
  open: Schema.Boolean,
  creating: Schema.Boolean,
  name: Schema.NullOr(Schema.String),
  hours: Schema.String,
  minutes: Schema.String,
  error: Schema.String,
  storageError: Schema.String,
  soundReady: Schema.Boolean,
  panelTop: Schema.Number,
});

/** The active slot forwards gestures and measurements to the root, never storage or audio results. */
export const TimerAction = UiSchema.TaggedEnum({
  Toggled: {},
  Collapsed: {},
  Measured: { bottom: Schema.Number },
  ToggledForm: { open: Schema.Boolean },
  Edited: { field: Schema.Literals(["name", "hours", "minutes"]), value: Schema.String },
  Submitted: { id: Schema.String, name: Schema.String, now: Schema.Number },
  Extended: { id: Schema.String, minutes: Schema.Number, now: Schema.Number },
  Dismissed: { id: Schema.String, header: Schema.Boolean },
  TestedSound: {},
  /** A tap elsewhere, such as an agenda step's timer, that should let this device chime later. */
  Unlocked: {},
});

const Message = UiSchema.TaggedEnum({
  Dispatched: { action: TimerAction },
  Ticked: { now: Schema.Number },
  StorageChanged: {},
  Loaded: { timers: TimersList, now: Schema.Number },
  Saved: { storageError: Schema.String },
  SoundChanged: { ready: Schema.Boolean },
  FailedSound: {},
});

const LoadTimers = Command.make("Timers/Load", {}, () =>
  Effect.sync(() => {
    let timers: typeof TimersList.Type = [];

    try {
      timers = Option.getOrElse(decodeTimers(localStorage.getItem(storageKey) ?? "[]"), () => []);
    } catch {
      // Blocked storage starts empty. Only a failed save needs a warning.
    }

    return Message.Loaded({ timers, now: Date.now() });
  }),
);

const SaveTimers = Command.make("Timers/Save", { args: { timers: TimersList } }, ({ timers }) =>
  Effect.sync(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(timers));

      return Message.Saved({ storageError: "" });
    } catch {
      return Message.Saved({ storageError: "Timers can’t be saved in this browser. Keep this page open." });
    }
  }),
);

function chime(audio: AudioContext) {
  for (const [index, frequency] of [523.25, 659.25].entries()) {
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    const start = audio.currentTime + index * 0.45;
    tone.type = "sine";
    tone.frequency.value = frequency;
    volume.gain.setValueAtTime(0, start);
    volume.gain.linearRampToValueAtTime(0.12, start + 0.04);
    volume.gain.exponentialRampToValueAtTime(0.001, start + 0.8);
    tone.connect(volume);
    volume.connect(audio.destination);
    tone.start(start);
    tone.stop(start + 0.85);
    tone.onended = () => {
      tone.disconnect();
      volume.disconnect();
    };
  }
}

class EnableSound extends Command.Service<EnableSound>()("Timers/EnableSound", {
  args: { test: Schema.optionalKey(Schema.Boolean) },
  success: Message,
}) {}

/** The device's chime; `ring` is silent until a tap has enabled sound. */
export class Alarm extends Context.Service<
  Alarm,
  {
    changes: Stream.Stream<boolean>;
    ring: () => void;
  }
>()("Timers/Alarm") {}

/** Provide alongside Timers on the root so a slot move never interrupts a running chime. */
export const timerLayer = Layer.unwrap(
  Effect.gen(function* () {
    let audio: AudioContext | undefined;
    const changes = yield* Queue.unbounded<boolean>();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (audio) {
          audio.onstatechange = null;
          void audio.close();
        }
      }),
    );

    const ring = () => {
      if (audio?.state === "running") chime(audio);
    };

    return Layer.merge(
      Layer.succeed(Alarm, { changes: Stream.fromQueue(changes), ring }),
      EnableSound.toLayer(({ test }) =>
        Effect.tryPromise(async () => {
          // Commands start inside the DOM listener. Resume before the first wait for user activation.
          audio ??= new AudioContext();
          audio.onstatechange = () => Queue.offerUnsafe(changes, audio?.state === "running");
          await audio.resume();

          if (audio.state !== "running") return Message.FailedSound();

          if (test) ring();

          return Message.SoundChanged({ ready: true });
        }).pipe(Effect.catch(() => Effect.succeed(Message.FailedSound()))),
      ),
    );
  }),
);

const tick = () => Message.Ticked({ now: Date.now() });

/** Deadlines, draft and drawer state survive page and dialog changes, independently of history. */
export const Timers = Component.define({
  name: "KitchenTimers",
  model: Model,
  message: Message,
  restore: false,
  shares: { value: ({ model }) => model, receives: ["Dispatched"] },
}).make({
  init: ($) =>
    $.set({
      timers: [],
      now: 0,
      open: false,
      creating: true,
      name: null,
      hours: "0",
      minutes: "10",
      error: "",
      storageError: "",
      soundReady: false,
      panelTop: 72,
    }).run(LoadTimers.make()),
  update: ($, message) => {
    const { timers, creating, hours, minutes } = $.model;

    switch (message._tag) {
      case "Ticked":
        return $.evolve({ now: message.now });
      case "StorageChanged":
        return $.run(LoadTimers.make());
      case "Loaded":
        return $.evolve({
          timers: message.timers,
          now: message.now,
          creating:
            Boolean(timers.length) === Boolean(message.timers.length) ? creating : !message.timers.length,
        });
      case "Saved":
        return $.evolve({ storageError: message.storageError });
      case "SoundChanged":
        return $.evolve({ soundReady: message.ready });
      case "FailedSound":
        return $.evolve({
          soundReady: false,
          error: "Sound is unavailable. The timer will still flash when it finishes.",
        });
      case "Dispatched":
        break;
    }

    const save = (timers: typeof TimersList.Type) => $.evolve({ timers }).run(SaveTimers.make({ timers }));
    const action = message.action;

    switch (action._tag) {
      case "Toggled":
        return $.evolve({ open: !$.model.open }).run(EnableSound.make());
      case "Collapsed":
        return $.evolve({ open: false });
      case "Measured":
        return $.evolve({ panelTop: action.bottom });
      case "ToggledForm":
        return $.evolve({ creating: action.open });
      case "Edited":
        return $.evolve({ [action.field]: action.value });
      case "Submitted": {
        const duration = Number(hours) * 60 + Number(minutes);
        const name = action.name.trim();

        if (!name || !Number.isInteger(duration) || duration <= 0) {
          return $.evolve({ error: "Add a name and set at least one minute." });
        }

        const startedAt = action.now;

        return save([...timers, { id: action.id, name, startedAt, endsAt: startedAt + duration * 60000 }])
          .evolve({ now: startedAt, name: null, error: "", creating: false })
          .run(EnableSound.make());
      }

      case "Extended":
        return save(
          timers.map((timer) =>
            timer.id === action.id
              ? { ...timer, endsAt: Math.max(timer.endsAt, action.now) + action.minutes * 60000 }
              : timer,
          ),
        )
          .evolve({ now: action.now })
          .run(EnableSound.make());
      case "Dismissed": {
        const kept = timers.filter((timer) => timer.id !== action.id);

        return save(kept).evolve({ creating: !kept.length || creating });
      }

      case "TestedSound":
        return $.evolve({ error: "" }).run(EnableSound.make({ test: true }));
      case "Unlocked":
        return $.run(EnableSound.make());
    }
  },
  subscriptions: ({ model }) => {
    const due = model.timers.filter((timer) => timer.endsAt <= model.now).length;

    return [
      Subscription.make("clock", Stream.tick(1000).pipe(Stream.map(tick))),
      HtmlSubscription.onWindow("focus", tick),
      HtmlSubscription.onVisibility(tick),
      Subscription.make(
        "storage",
        Stream.fromEventListener<StorageEvent>(window, "storage").pipe(
          Stream.filter((event) => event.key === storageKey || event.key === null),
          Stream.map(() => Message.StorageChanged()),
        ),
      ),
      Subscription.make(
        "sound",
        Stream.unwrap(
          Alarm.useSync(({ changes }) =>
            changes.pipe(Stream.map((ready) => Message.SoundChanged({ ready }))),
          ),
        ),
      ),
      model.soundReady &&
        due > 0 &&
        Subscription.make("ring", due, () =>
          Stream.unwrap(Alarm.useSync(({ ring }) => Stream.tick(12000).pipe(Stream.map(ring), Stream.drain))),
        ),
    ];
  },
});

/** Restrict sends from the panel to actions the slot can observe. */
export const dispatchTimer = (action: typeof TimerAction.Type) => Message.Dispatched({ action });
