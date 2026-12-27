'use strict'

/**
 * Runs the charger decisions (decide.js) against the Wallbox api: capability
 * commands, the flow card current, the work after every poll and the retries
 * after a throttle. Homey-free: the clock, timers, store and api are injected.
 *
 * Core rule: others (the Wallbox app, website, other integrations) can change
 * the charger at any time. The latest poll is the truth, never our own last
 * write. Only a PUT response overrides the polled current, until the next poll.
 *
 * Writes run one at a time (commands, the card, poll work, the queued current).
 */

const { STATUS, CAR_CONNECTED, COMMAND, ERR, MSG, CAP, MODE, FLOW, TIMING, MIN_AMP, VOLT } = require('../contract')
const decide = require('./decide')
const { PhaseMeter, reading } = require('../phases')
const { errorMessage } = require('../wallbox/errors')

const FOLLOW_CHECKS = 3 // polls a follow check may take
const FOLLOW_SLACK = 5 * 1000
const SERIAL_SLOW = 5 * 1000 // log when a write waits this long behind the previous one
const PAUSE = 'pause'
const RESUME = 'resume'

// Power flows: a Stop is still to do, a Start is already done
const flowing = view => Boolean(view && (view.status === STATUS.CHARGING || view.status === STATUS.DISCHARGING))

// Waits for solar or a schedule: the charger starts by itself later
const startsLater = view => Boolean(view && (view.status === STATUS.ECO_SMART || view.status === STATUS.SCHEDULED))

// When a poll was sent: a poll shows the charger as it was then, also when its answer comes later
const sentAt = (view, now) => (Number.isFinite(view && view.at) ? view.at : now)

/**
 * Stored targetPaused
 *
 * @param {*} value - store value
 * @return {Object|null} { at, confirmed } or null
 */
function storedPause(value) {
  if (value && Number.isFinite(value.at) && typeof value.confirmed === 'boolean')
    return { at: value.at, confirmed: value.confirmed }
  return null
}

function samePause(a, b) {
  return a === b || Boolean(a && b && a.at === b.at && a.confirmed === b.confirmed)
}

class ChargerController {

  /**
   * @param {Object} options
   * @param {Object} options.api - WallboxApi: setCurrent, pause, resume, setLocked, setEcoSmart
   * @param {string} options.chargerId
   * @param {Function} options.now - time in ms
   * @param {Object} options.timers - { setTimeout(fn, ms), clearTimeout(handle) }
   * @param {Object} options.store - { get(key), set(key, value) → Promise }: 'phases', 'targetPaused'
   * @param {Function} options.log - (message)
   * @param {Function} options.t - (key, vars) translate
   * @param {Object} options.caps - { get(id), set(id, value) } capability values, newest first
   * @param {Function} options.requestPoll - (ms) poll sooner
   * @param {Function} options.onEvent - (trigger, tokens) fire a flow trigger
   */
  constructor({ api, chargerId, now, timers, store, log, t, caps, requestPoll, onEvent }) {
    this.api = api
    this.chargerId = chargerId
    this.now = now
    this.timers = timers
    this.store = store
    this.log = log || (() => {})
    this.t = t
    this.caps = caps
    this.requestPoll = requestPoll || (() => {})
    this.onEvent = onEvent || (() => {})

    this.view = null // latest View
    this.observed = null // set current: latest poll, or the PUT response after it
    this.lastIncreaseAt = null
    this.queued = null // increase waiting for the window's end { amps, at, homey }
    this.queueTimer = null
    this.meter = new PhaseMeter(store.get('phases'))
    this.targetPaused = storedPause(store.get('targetPaused'))
    this.follow = null // { command, at, seenWaiting }
    this.switched = null // our last pause/resume { action, at }, not repeated until a poll catches up
    this.retries = { stop: null, current: null } // throttled safety commands { at, retryAt[, amps] }
    this.blockedUntil = 0 // throttled: poll work writes nothing before this
    this.wanted = {} // target power and mode of a batch Homey hasn't stored yet { [id]: { value } }
    this.chargingAt = null // our last Start or Stop that went through
    this.checkAt = null // the poll asked for after a command: one sent from then on
    this.chain = Promise.resolve()
  }

  /**
   * Phases for the amps: measured or seen this session, else the last known
   * ones. More phases give fewer amps, so a reading of this session counts
   * before the meter calls it stable (no 22 A for a new 3-phase car).
   */
  get phases() {
    return this.meter.session || this.sessionReading || this.meter.phases
  }

  /**
   * Phases measured this session, else 1, for the minimum
   */
  get measuredPhases() {
    return this.meter.measured
  }

  /**
   * Phases for the target minimum: measured this session, else the highest
   * whole-phase reading seen this session, else 1 (any car can start). The
   * reading is kept while paused (no power, no reading): otherwise a pause
   * for a 3-phase car would drop the minimum to 1 phase and resume again.
   */
  minimumPhases() {
    return this.meter.session || this.sessionReading || 1
  }

  /**
   * Phases for the flowing current of a poll: measured or seen this session,
   * else this poll's reading, else the last known ones
   *
   * @param {string|null} status - STATUS id
   * @param {number|null} amps - set current
   * @param {number} kw - charging power
   * @return {number}
   */
  phasesFor(status, amps, kw) {
    const known = this.meter.session || this.sessionReading || reading(status, amps, kw) || this.meter.phases
    // More power than fits on fewer phases: at least that many (ramping up, phases not
    // measured yet). Not right after a current change: the power is still the old one
    const steady = Boolean(this.view && this.view.maxCurrent === amps)
    const ratio = steady && amps > 0 && kw > 0 ? (kw * 1000) / (VOLT * amps) : 0
    const least = Math.min(3, Math.max(1, Math.ceil(ratio - 0.1)))
    return Math.max(known, least)
  }

  /**
   * A batch of the multi-capability listener
   *
   * @param {Object} batch - subset of { target_power, target_power_mode, evcharger_charging }
   * @return {Promise} rejects with a translated Error
   */
  command(batch) {
    batch = batch || {}
    // Homey stores the values of a batch only after the listener is done, so
    // work queued meanwhile reads the batch values from here
    const wanted = {}
    for (const id of [CAP.TARGET_MODE, CAP.TARGET_POWER])
      if (batch[id] !== undefined)
        wanted[id] = this.wanted[id] = { value: batch[id] }
    return this.serial(() => this.runCommand(batch), 'command').catch(error => {
      // A refused batch makes Homey drop all its values: only the Start or
      // Stop failed, so the target power and mode are set again
      for (const [id, entry] of Object.entries(wanted))
        if (this.wanted[id] === entry)
          this.caps.set(id, entry.value)
      throw error
    })
  }

  /**
   * Target power or mode: the newest one asked for, also before Homey stored it
   *
   * @param {string} id - CAP.TARGET_MODE or CAP.TARGET_POWER
   * @return {*}
   */
  capability(id) {
    const entry = this.wanted[id]
    const stored = this.caps.get(id)
    if (!entry)
      return stored
    if (stored === entry.value)
      delete this.wanted[id] // Homey has it now
    return entry.value
  }

  /**
   * Set the charging current (flow card), only outside Homey mode
   *
   * @param {number} amps - A, a fraction is rounded down
   * @return {Promise<Object>} { result: 'sent'|'queued'|'unchanged', amps, seconds }
   */
  setCurrent(amps) {
    return this.serial(async () => {
      if (this.capability(CAP.TARGET_MODE) === MODE.HOMEY)
        throw new Error(this.t(MSG.HOMEY_CONTROLS))
      const max = decide.maxAmps(this.view && this.view.maxAvailable)
      amps = Math.floor(Number(amps)) // a number tag can be 10.7; the poll shows whole amps
      if (!(amps >= MIN_AMP && amps <= max))
        throw new Error(this.t(MSG.CURRENT_RANGE, { min: MIN_AMP, max }))

      const at = this.now()
      const lower = this.observed != null && amps < this.observed
      try {
        return await this.applyCurrent(amps, false)
      } catch (error) {
        const retryAt = this.throttled(error)
        if (retryAt && lower)
          this.retries.current = { amps, at, retryAt }
        throw this.fail(error, 'Set current')
      }
    })
  }

  /**
   * @param {boolean} locked
   * @return {Promise} rejects with a translated Error
   */
  setLocked(locked) {
    return this.serial(async () => {
      // Only a poll newer than our last lock write counts (one before it is stale)
      if (this.view && this.view.locked === Boolean(locked) && this.newerThan(this.lockAt))
        return this.log(`Lock: the latest poll shows ${locked ? 'locked' : 'unlocked'} already, not sent`)
      await this.write(locked ? 'Lock' : 'Unlock', () => this.api.setLocked(this.chargerId, Boolean(locked)))
      this.lockAt = this.now()
    })
  }

  /**
   * @param {string} mode - ECO_SMART id
   * @return {Promise} rejects with a translated Error
   */
  setEcoSmart(mode) {
    return this.serial(async () => {
      if (this.view && this.view.ecoSmart === mode && this.newerThan(this.ecoSmartAt))
        return this.log(`Eco-Smart: the latest poll shows ${mode} already, not sent`)
      await this.write(`Eco-Smart ${mode}`, () => this.api.setEcoSmart(this.chargerId, mode))
      this.ecoSmartAt = this.now()
      this.pollAfter() // off while waiting for solar starts charging, eco may pause it
    })
  }

  /**
   * Hand charging back to the Wallbox automations (Eco-Smart, schedule), like
   * Resume in the Wallbox app after a Stop. Start overrides them instead. No
   * follow check: whether it charges then depends on the sun or the schedule.
   *
   * @return {Promise} rejects with a translated Error
   */
  resumeAutomations() {
    return this.serial(async () => {
      if (this.capability(CAP.TARGET_MODE) === MODE.HOMEY)
        throw new Error(this.t(MSG.HOMEY_CONTROLS))
      if (startsLater(this.view))
        return this.log(`Resume automations: the latest poll shows ${this.view.status} already, not sent`)
      this.retries.stop = null // the newer command
      try {
        await this.api.resumeAutomations(this.chargerId)
      } catch (error) {
        this.throttled(error) // not retried, like a Start
        throw this.refusal(error, 'Resume automations')
      }
      this.log('Sent resume automations')
      this.pollAfter()
    })
  }

  /**
   * A write of ours to this capability went through after the poll was sent,
   * so the poll still shows the value from before it
   *
   * @param {string} id - CAP id
   * @param {number} at - when the poll was sent (View.at)
   * @return {boolean}
   */
  wroteAfter(id, at) {
    const written = id === CAP.LOCKED ? this.lockAt : id === CAP.CHARGING ? this.chargingAt : null
    return written != null && Number.isFinite(at) && at < written
  }

  /**
   * The charger is paused by the app for target power, not by the user, the
   * car or a solar or power wait ("paused by Homey" condition)
   *
   * @return {boolean}
   */
  pausedByHomey() {
    return Boolean(this.targetPaused && this.view && this.view.status === STATUS.PAUSED)
  }

  /**
   * Work after a poll: phases, follow check, due retries, reconcile.
   * Never throws.
   *
   * @param {Object} view - View of this poll
   * @return {Promise}
   */
  async onPoll(view) {
    try {
      // The device drops a poll answered after a newer one, so this is the newest
      if (!view || this.disposed)
        return
      const now = this.now()
      const prev = this.view
      this.view = view
      await this.updatePhases(view, prev, now)
      this.checkFollow(view, now)
      // The poll asked for after a command: a regular one sent before it took its place, so ask again
      if (this.checkAt != null && sentAt(view, now) < this.checkAt - FOLLOW_SLACK)
        this.requestPoll(Math.max(0, this.checkAt - now))
      else
        this.checkAt = null
      // Caught up with our pause or resume: a poll sent long enough after it
      if (this.switched && sentAt(view, now) - this.switched.at >= TIMING.FOLLOW_DELAY - FOLLOW_SLACK)
        this.switched = null
      this.observe(view)
      return this.queuePollWork()
    } catch (error) {
      this.log(`Poll work failed: ${error && error.message}`)
    }
  }

  /**
   * Retries and reconcile after a poll, in the write queue behind running
   * commands. Only one waits at a time: it runs on the newest poll, so polls
   * that come in while a command runs don't pile up.
   *
   * @return {Promise} resolves when this work is done, never rejects
   */
  queuePollWork() {
    if (this.pollWork)
      return this.pollWork
    const work = this.serial(async () => {
      this.pollWork = null
      const now = this.now()
      await this.runRetries(this.view, now)
      await this.reconcile(this.capability(CAP.TARGET_MODE), this.capability(CAP.TARGET_POWER), true)
    }, 'poll work').catch(error => this.log(`Poll work failed: ${error && error.message}`))
    this.pollWork = work
    return work
  }

  // Commands

  /**
   * One batch: Stop, else Start, else a switch to Automatic, else the target in Homey mode
   *
   * @param {Object} batch - changed capability values
   */
  async runCommand(batch) {
    const has = id => batch[id] !== undefined
    const mode = has(CAP.TARGET_MODE) ? batch[CAP.TARGET_MODE] : this.capability(CAP.TARGET_MODE)
    const target = has(CAP.TARGET_POWER) ? batch[CAP.TARGET_POWER] : this.capability(CAP.TARGET_POWER)
    if (batch[CAP.CHARGING] === false)
      return this.stop()
    if (batch[CAP.CHARGING] === true)
      return this.start(mode, target)
    if (batch[CAP.TARGET_MODE] === MODE.DEVICE)
      return this.resumeOwnPause()
    if (mode === MODE.HOMEY && (has(CAP.TARGET_POWER) || batch[CAP.TARGET_MODE] === MODE.HOMEY))
      return this.reconcile(mode, target, false)
  }

  /**
   * Stop: always pause, and forget our own pause (this one is the user's).
   * Urgent: also sent while the account backs off, it may protect a fuse
   */
  async stop() {
    const at = this.now()
    this.setTargetPaused(null)
    this.retries.stop = null
    try {
      await this.sendSwitch(PAUSE, true)
    } catch (error) {
      // Wallbox refuses a pause when the charger isn't charging ("wrong current
      // status"): when the latest poll agrees, the Stop is already done. Not
      // while it waits for solar or a schedule: it would start by itself later
      if (this.alreadyDone(error, !flowing(this.view) && !startsLater(this.view), 'not charging')) {
        this.arm(COMMAND.STOP)
        return
      }
      const retryAt = this.throttled(error)
      if (retryAt)
        this.retries.stop = { at, retryAt }
      const failure = this.fail(error, 'Stop')
      if (failure.code === ERR.REFUSED && startsLater(this.view))
        failure.message = this.t(MSG.STOP_WAITING)
      throw failure
    }
    this.chargingAt = this.now()
    this.arm(COMMAND.STOP)
  }

  /**
   * Start: always resume. In Homey mode the amps follow the target first, and
   * a target below the minimum fails: Homey Energy would pause it again.
   *
   * @param {string|null} mode - target_power_mode after this batch
   * @param {number|null} target - target_power after this batch
   */
  async start(mode, target) {
    this.retries.stop = null // the newer command, also when it fails
    if (mode === MODE.HOMEY) {
      if (target == null || target < decide.minPower(this.minimumPhases()))
        throw new Error(this.t(MSG.HOMEY_CONTROLS))
      const amps = decide.ampsForPower(target, this.phases, this.view && this.view.maxAvailable)
      try {
        await this.applyCurrent(amps, true)
      } catch (error) {
        this.throttled(error)
        throw this.fail(error, 'Start current')
      }
    }

    // A resume we sent moments ago (e.g. switching to Automatic) and no poll since: don't send it twice
    const resumed = this.switched && this.switched.action === RESUME && !this.newerThan(this.switched.at)
    try {
      if (resumed)
        this.log('Start: our resume of moments ago is still on its way, not sent again')
      else
        await this.sendSwitch(RESUME)
    } catch (error) {
      // Wallbox refuses a resume while charging: when the latest poll shows
      // charging, the Start is already done
      if (!this.alreadyDone(error, flowing(this.view), 'charging')) {
        this.throttled(error) // a Start is not retried
        throw this.refusal(error, 'Start')
      }
    }
    this.setTargetPaused(null)
    this.chargingAt = this.now()
    this.arm(COMMAND.START)
  }

  /**
   * Translated Error for a failed Start: a refusal says why when the latest
   * poll shows it (no car, locked with car)
   */
  refusal(error, what) {
    const failure = this.fail(error, what)
    const refused = failure.code === ERR.REFUSED && this.view
    if (refused && this.view.carConnected === false)
      failure.message = this.t(MSG.NO_CAR) // also when locked: without a car unlocking won't help
    else if (refused && this.view.status === STATUS.LOCKED_CAR)
      failure.message = this.t(MSG.LOCKED)
    return failure
  }

  /**
   * A refused pause or resume when the latest poll shows the charger is
   * already where the command wants it
   *
   * @param {Error} error - api error
   * @param {boolean} done - the latest poll shows the wanted state
   * @param {string} state - for the log
   * @return {boolean}
   */
  alreadyDone(error, done, state) {
    if (!(error && error.code === ERR.REFUSED && done))
      return false
    this.log(`Refused by Wallbox, the latest poll shows ${state} already`)
    return true
  }

  /**
   * Automatic: undo our own pause once a poll confirmed it and the charger is
   * still paused. Runs at the switch and at every poll
   * after it, so a pause confirmed after the switch, or a resume that failed,
   * is undone too. Otherwise the charger is left as it is.
   */
  async resumeOwnPause() {
    const own = this.targetPaused
    if (!own || !own.confirmed || !this.view || this.view.status !== STATUS.PAUSED)
      return
    try {
      await this.sendSwitch(RESUME)
      this.setTargetPaused(null)
      this.pollAfter()
    } catch (error) {
      this.throttled(error) // tried again at the first poll after retryAt
      this.log(`Could not resume own pause: ${error && error.message}`)
      if (error && error.code === ERR.REFUSED)
        this.setTargetPaused(null) // Wallbox won't resume it: no longer ours to undo
    }
  }

  /**
   * Make the charger follow the target power, against the latest poll
   *
   * @param {string|null} mode - target_power_mode
   * @param {number|null} target - target_power
   * @param {boolean} fromPoll - errors are logged instead of thrown
   */
  async reconcile(mode, target, fromPoll) {
    const now = this.now()
    const view = this.view && { ...this.view, maxCurrent: this.observed }
    this.setTargetPaused(decide.nextTargetPaused(this.targetPaused, view, now))
    if (fromPoll && now < this.blockedUntil)
      return
    if (mode !== MODE.HOMEY) {
      if (fromPoll && mode === MODE.DEVICE)
        await this.resumeOwnPause()
      return
    }

    const result = decide.reconcile({
      view, mode, target, phases: this.phases, measuredPhases: this.minimumPhases(), targetPaused: this.targetPaused, now
    })
    const errors = []
    if (result.amps == null)
      this.setQueue(null) // nothing newer to send
    else
      await this.applyCurrent(result.amps, true).catch(error => errors.push(error))

    // Our pause or resume is not repeated before a poll catches up with it
    const repeat = this.switched && this.switched.action === result.action
    if (result.action && !repeat)
      await this.sendSwitch(result.action).then(() => {
        this.setTargetPaused(result.targetPaused)
        this.pollAfter()
      }, error => errors.push(error))
    this.report(errors)
  }

  /**
   * Errors of a reconcile, only logged, never thrown: a thrown error would
   * make Homey drop the new target. The next poll reconciles again (after
   * retryAt when throttled), so a target pause and a lower current are retried.
   */
  report(errors) {
    const throttled = errors.find(error => error && error.code === ERR.THROTTLED)
    if (throttled)
      this.throttled(throttled)
    for (const error of errors)
      this.fail(error, 'Target power')
  }

  // Current

  /**
   * Set a current through the throttle
   *
   * @param {number} wanted - A
   * @param {boolean} homey - wanted by Homey Energy (dropped when Homey mode ends)
   * @return {Promise<Object>} { result, amps, seconds }; rejects with the api error
   */
  async applyCurrent(wanted, homey) {
    const now = this.now()
    const plan = decide.planCurrent({ wanted, observed: this.observed, lastIncreaseAt: this.lastIncreaseAt, queued: this.queued, now })
    this.retries.current = null // a newer current decision
    this.setQueue(plan.queue, homey)
    if (plan.queue)
      return { result: 'queued', amps: plan.queue.amps, seconds: Math.ceil((plan.queue.at - now) / 1000) }
    if (plan.send == null)
      return { result: 'unchanged', amps: wanted, seconds: 0 }

    const increase = this.observed == null || plan.send > this.observed
    // A lower current from the card may protect a fuse: also sent while the account
    // backs off. Not one for a target power: Homey Energy can change that all the time
    const urgent = !homey && this.observed != null && plan.send < this.observed
    const set = await this.api.setCurrent(this.chargerId, plan.send, { urgent })
    // Times of the answer: the PUT may have waited for budget, and a poll sent
    // while it waited shows the current from before it
    const sent = this.now()
    this.observed = Number.isFinite(set) ? set : plan.send
    this.putAt = sent
    this.log(`Sent current ${plan.send} A, charger reports ${this.observed} A`)
    if (increase)
      this.lastIncreaseAt = sent
    return { result: 'sent', amps: this.observed, seconds: 0 }
  }

  /**
   * Replace the queued increase, and its timer for the window's end
   *
   * @param {Object|null} queue - { amps, at } from planCurrent
   * @param {boolean} homey - wanted by Homey Energy
   */
  setQueue(queue, homey) {
    if (this.queueTimer)
      this.timers.clearTimeout(this.queueTimer)
    this.queueTimer = null
    this.queued = queue ? { amps: queue.amps, at: queue.at, homey } : null
    if (!queue)
      return

    const queued = this.queued
    this.queueTimer = this.timers.setTimeout(() => {
      this.queueTimer = null
      this.serial(() => this.flushQueue(queued)).catch(error => this.log(`Queued current failed: ${error.message}`))
    }, Math.max(0, queue.at - this.now()))
  }

  /**
   * The window ended: send the queued value, planned against the current now
   */
  async flushQueue(queued) {
    if (this.queued !== queued)
      return // replaced or dropped
    this.setQueue(null)
    if (queued.homey && this.capability(CAP.TARGET_MODE) !== MODE.HOMEY)
      return
    try {
      await this.applyCurrent(queued.amps, queued.homey)
    } catch (error) {
      this.throttled(error) // an increase is not retried
      this.fail(error, 'Queued current')
    }
  }

  /**
   * The poll is the truth for the set current
   *
   * @param {Object} view - View of this poll
   */
  observe(view) {
    // A poll sent before our last PUT is older than its response
    if (this.putAt != null && Number.isFinite(view.at) && view.at < this.putAt)
      return
    const current = view.maxCurrent == null ? null : view.maxCurrent
    // Changed elsewhere: a queued card value is older than that change
    if (current !== this.observed && this.queued && !this.queued.homey)
      this.setQueue(null)
    this.observed = current
  }

  // Pause and resume

  /**
   * Pause or resume, remembered until a poll catches up with it
   *
   * @param {string} action - 'pause' or 'resume'
   * @param {boolean} [urgent] - a pause that is also sent during a back-off
   */
  async sendSwitch(action, urgent = false) {
    if (action === PAUSE)
      await this.api.pause(this.chargerId, { urgent })
    else
      await this.api.resume(this.chargerId)
    this.switched = { action, at: this.now() }
    this.log(`Sent ${action}`)
  }

  /**
   * The latest poll was sent after a write made at `at` (or there was none)
   *
   * @param {number|null|undefined} at - ms of our write
   * @return {boolean}
   */
  newerThan(at) {
    return at == null || !Number.isFinite(this.view && this.view.at) || this.view.at > at
  }

  /**
   * Ask for the poll about 30 s after a command that changes charging (Start,
   * Stop, a target pause or resume, Eco-Smart, Resume automations): the
   * charger shows the change by then. A regular poll that comes first takes
   * its place in the poller, so onPoll asks again.
   */
  pollAfter() {
    this.checkAt = this.now() + TIMING.FOLLOW_DELAY
    this.requestPoll(TIMING.FOLLOW_DELAY)
  }

  /**
   * Check at a later poll whether the charger followed a Start or Stop. Counts
   * from now, after the command went through (it may have waited for budget).
   */
  arm(command) {
    this.pollAfter()
    this.follow = { command, at: this.now(), seenWaiting: false, checks: 0 }
  }

  /**
   * Follow check at a poll; fires not_followed when the charger did not follow
   */
  checkFollow(view, now) {
    const follow = this.follow
    if (!follow)
      return
    // Too early: the charger needs time, and a poll sent before the command
    // shows the old state even when its answer comes later. Count from when
    // the poll was sent (a little slack: a poll asked for just before it counts).
    // onPoll asks for the follow poll again
    if (sentAt(view, now) - follow.at < TIMING.FOLLOW_DELAY - FOLLOW_SLACK)
      return
    // Gives up after a few polls (a waiting reason needs two), however long the interval
    follow.checks = (follow.checks || 0) + 1
    if (follow.checks > FOLLOW_CHECKS || now - follow.at >= FOLLOW_CHECKS * TIMING.FOLLOW_EXPIRE) {
      this.follow = null
      this.log(`Follow check of ${follow.command} expired`)
      return
    }

    const result = decide.followCheck(follow.command, view, follow.seenWaiting)
    if (!result.done) {
      follow.seenWaiting = result.seenWaiting
      return
    }
    this.follow = null
    if (result.reason)
      this.emit(FLOW.TRIGGER.NOT_FOLLOWED, { command: follow.command, reason: result.reason })
  }

  /**
   * Fire a flow trigger, errors only logged
   */
  emit(trigger, tokens) {
    try {
      Promise.resolve(this.onEvent(trigger, tokens)).catch(error => this.log(`Trigger ${trigger} failed: ${error && error.message}`))
    } catch (error) {
      this.log(`Trigger ${trigger} failed: ${error && error.message}`)
    }
  }

  /**
   * Set our own pause { at, confirmed } or null, stored when it changes
   */
  setTargetPaused(value) {
    if (samePause(value, this.targetPaused))
      return
    this.targetPaused = value
    this.save('targetPaused', value)
  }

  // Retries

  /**
   * Note a throttle: poll work holds its writes until retryAt, and a poll is
   * asked for right after it
   *
   * @return {number|null} retryAt, null when the error is no throttle
   */
  throttled(error) {
    if (!(error && error.code === ERR.THROTTLED))
      return null
    const now = this.now()
    const retryAt = error.retryAt > now ? error.retryAt : now + TIMING.BACKOFF[0]
    this.blockedUntil = Math.max(this.blockedUntil, retryAt)
    this.requestPoll(retryAt - now)
    return retryAt
  }

  /**
   * Run throttled safety commands at the first poll after retryAt, only while
   * the same session is open and for at most TIMING.RETRY_EXPIRE. A target
   * pause and a lower current from the target are retried by the reconcile
   * of that poll, which decides with the latest target.
   */
  async runRetries(view, now) {
    const car = CAR_CONNECTED[view.status]
    for (const kind of ['stop', 'current']) {
      const intent = this.retries[kind]
      if (!intent)
        continue
      if (car === false || now - intent.at > TIMING.RETRY_EXPIRE) {
        this.retries[kind] = null
        this.log(`Retry of ${kind} dropped`)
        continue
      }
      if (now < intent.retryAt || car !== true)
        continue

      this.retries[kind] = null
      try {
        if (kind === 'stop') {
          await this.sendSwitch(PAUSE)
          this.setTargetPaused(null)
          this.pollAfter()
        } else if (this.capability(CAP.TARGET_MODE) !== MODE.HOMEY && (this.observed == null || intent.amps < this.observed))
          await this.applyCurrent(intent.amps, false) // still lower than the charger has
      } catch (error) {
        const retryAt = this.throttled(error)
        if (retryAt)
          this.retries[kind] = { ...intent, retryAt }
        else
          this.fail(error, `Retry of ${kind}`)
      }
    }
  }

  /**
   * Device removed: no timers or writes after this
   */
  dispose() {
    this.setQueue(null)
    this.retries = { stop: null, current: null }
    this.follow = null
    this.checkAt = null
    this.disposed = true
  }

  // Helpers

  /**
   * Run after the writes before it, also when those failed
   *
   * @param {Function} task - returns a promise
   * @return {Promise} result of the task
   */
  serial(task, what = 'task') {
    const queued = this.now()
    const run = this.chain.then(() => {
      const waited = this.now() - queued
      if (waited > SERIAL_SLOW)
        this.log(`${what} waited ${Math.round(waited / 1000)} s for the one before it`)
      return this.disposed ? undefined : task()
    })
    this.chain = run.catch(() => {})
    return run
  }

  /**
   * A plain write (lock, Eco-Smart), logged. Lock gets no extra poll: the next regular one shows it.
   */
  async write(what, request) {
    try {
      await request()
    } catch (error) {
      this.throttled(error)
      throw this.fail(error, what)
    }
    this.log(`Sent ${what}`)
  }

  /**
   * Phase meter update, 'phases' stored when the last known value changes
   */
  async updatePhases(view, prev, now) {
    // A whole-phase reading counts once the set current is the same as at the
    // poll before (right after a change the power is still the old one)
    if (CAR_CONNECTED[view.status] === false)
      this.sessionReading = null
    const now1 = reading(view.status, view.maxCurrent, (view.powerW || 0) / 1000)
    if (now1 && prev && prev.maxCurrent === view.maxCurrent)
      this.sessionReading = Math.max(this.sessionReading || 0, now1)

    const last = this.meter.last
    this.meter.update(view.status, view.maxCurrent, (view.powerW || 0) / 1000, now)
    if (this.meter.last !== last)
      await this.save('phases', this.meter.last)
  }

  /**
   * Store a value, errors only logged
   */
  async save(key, value) {
    try {
      await this.store.set(key, value)
    } catch (error) {
      this.log(`Could not store ${key}: ${error && error.message}`)
    }
  }

  /**
   * Translated Error for an api error (WallboxError)
   *
   * @param {Error} error - api error
   * @param {string} what - for the log
   * @return {Error} message from MSG, code of the api error
   */
  fail(error, what) {
    const code = (error && error.code) || null
    this.log(`${what} failed: ${code || 'error'} ${error && error.message}`)
    const result = new Error(errorMessage(error, this.t, this.now()))
    result.code = code
    return result
  }

}

module.exports = { ChargerController }
