// SPDX-License-Identifier: GPL-3.0-or-later
// Zooms the whole monitor in and out of the overview instead of just the work area,
// so the desktop strip behind the top panel stops popping in and out.
// Also tames the touchpad overview swipe: lower sensitivity and per-frame smoothing.
//
// Ported from Overview Seamless Zoom by jguece, GPL-2.0-or-later:
// https://gitlab.com/jguece/overview-seamless-zoom

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import St from 'gi://St';

import { InjectionManager } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { ControlsState } from 'resource:///org/gnome/shell/ui/overviewControls.js';
import { Workspace, WorkspaceBackground } from 'resource:///org/gnome/shell/ui/workspace.js';

// Keep in sync with the shell's src/shell-workspace-background.c
const BACKGROUND_MARGIN = 12;

// Touchpad swipe distance multiplier and smoothing time constant in ms
const SWIPE_DISTANCE_SCALE = 1.5;
const SWIPE_SMOOTHING_MS = 50;
// Release animation speed range, as ms to travel one full overview state, and a floor
const RELEASE_FASTEST_MS = 350;
const RELEASE_SLOWEST_MS = 450;
const RELEASE_MIN_MS = 350;

let _overviewHiddenId = 0;
let _controlsLayout = null;
let _origComputeBox = null;
let _injections = null;
let _touchpadGesture = null;
let _swipeTracker = null;
let _origTrackerEmit = null;
let _controls = null;
let _smoothTimeline = null;
let _smoothTarget = 0;
let _smoothStep = 0;

// Replaces the C base class allocation, which offsets and oversizes the wallpaper so
// only the work-area crop stays visible.
const SeamlessWorkspaceBackground = GObject.registerClass(
class SeamlessWorkspaceBackground extends WorkspaceBackground {
    vfunc_allocate(box) {
        const { scaleFactor } = St.ThemeContext.get_for_stage(global.stage);
        const [width, height] = box.get_size();

        const scaledHeight = Math.max(height - BACKGROUND_MARGIN * 2 * scaleFactor, 0);
        const scaledWidth = height > 0 ? (scaledHeight / height) * width : 0;

        const scaledBox = new Clutter.ActorBox();
        scaledBox.set_origin(
            box.x1 + (width - scaledWidth) / 2,
            box.y1 + (height - scaledHeight) / 2);
        scaledBox.set_size(scaledWidth, scaledHeight);

        const myBox = box.interpolate(scaledBox, this._stateAdjustment.value);
        this.set_allocation(myBox);
        this._bin.allocate(this.get_theme_node().get_content_box(myBox));
    }

    // Left unset so Mutter's rounded clip covers the whole monitor.
    _updateRoundedClipBounds() {}
});

function patchWorkspace(workspace) {
    const layout = workspace._container.layout_manager;

    // WorkspaceLayout takes the card's aspect ratio and the preview positions from
    // _workarea; serve the full monitor rect instead. Cached, this is a per-frame path.
    Object.defineProperty(layout, '_workarea', {
        configurable: true,
        get() {
            const monitor = Main.layoutManager.monitors[this._monitorIndex];
            if (!monitor)
                return Main.layoutManager.getWorkAreaForMonitor(this._monitorIndex);
            if (this._kiwiMonitor !== monitor) {
                this._kiwiMonitor = monitor;
                this._kiwiRect = new Mtk.Rectangle({
                    x: monitor.x,
                    y: monitor.y,
                    width: monitor.width,
                    height: monitor.height,
                });
            }
            return this._kiwiRect;
        },
        set() {},
    });

    const stock = workspace._background;
    workspace._background = new SeamlessWorkspaceBackground(
        workspace.monitorIndex, layout.stateAdjustment);
    workspace.replace_child(stock, workspace._background);
    stock.destroy();
}

function restoreWorkspace(workspace) {
    const layout = workspace._container.layout_manager;

    if (Object.getOwnPropertyDescriptor(layout, '_workarea')?.get) {
        delete layout._workarea;
        layout._workarea = Main.layoutManager.getWorkAreaForMonitor(layout._monitorIndex);
        layout._needsLayout = true;
        layout.layout_changed();
    }

    if (workspace._background instanceof SeamlessWorkspaceBackground) {
        const seamless = workspace._background;
        workspace._background = new WorkspaceBackground(
            workspace.monitorIndex, layout.stateAdjustment);
        workspace.replace_child(seamless, workspace._background);
        seamless.destroy();
    }
}

// Only reaches anything while the overview is open; workspaces are rebuilt on show.
function restoreLiveWorkspaces() {
    const display = Main.overview._overview.controls._workspacesDisplay;
    for (const view of display._workspacesViews) {
        const inner = view._workspacesView ?? view;
        const workspaces = inner._workspaces ?? (inner._workspace ? [inner._workspace] : []);
        workspaces.forEach(restoreWorkspace);
    }
}

function applyPatches() {
    // At ControlsState.HIDDEN the workspace card must cover the whole primary monitor.
    _controlsLayout = Main.overview._overview.controls.layout_manager;
    const origComputeBox = _controlsLayout._computeWorkspacesBoxForState;
    _origComputeBox = origComputeBox;
    _controlsLayout._computeWorkspacesBoxForState = function (state, ...args) {
        const box = origComputeBox.call(this, state, ...args);
        const monitor = Main.layoutManager.primaryMonitor;
        if (state === ControlsState.HIDDEN && monitor) {
            const workArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
            box.set_origin(box.x1 - (workArea.x - monitor.x), box.y1 - (workArea.y - monitor.y));
            box.set_size(monitor.width, monitor.height);
        }
        return box;
    };

    _injections = new InjectionManager();
    _injections.overrideMethod(Workspace.prototype, '_init',
        original => function (metaWorkspace, monitorIndex, overviewAdjustment) {
            original.call(this, metaWorkspace, monitorIndex, overviewAdjustment);
            if (monitorIndex === Main.layoutManager.primaryIndex)
                patchWorkspace(this);
        });

    // The tracker binds its handlers at construction, so scale the distance where the
    // touchpad gesture emits it. Touchscreen swipes keep 1:1 tracking.
    _swipeTracker = Main.overview._swipeTracker;
    _touchpadGesture = _swipeTracker._touchpadGesture;
    const origEmit = _touchpadGesture.emit;
    _touchpadGesture.emit = function (name, ...args) {
        if (name === 'update' || name === 'end')
            args[args.length - 1] *= SWIPE_DISTANCE_SCALE;
        return origEmit.call(this, name, ...args);
    };

    // GNOME 51 Overview binds _gestureEnd at construction. HIDDEN may only move
    // to SHOWING, and _gestureUpdate ignores progress 0, so a cancelled swipe or
    // a flick that snaps on release throws. Intercept the tracker end signal
    // before that bound handler runs.
    _origTrackerEmit = _swipeTracker.emit;
    _swipeTracker.emit = function (name, ...args) {
        if (name === 'end' && Main.overview._shownState === 'HIDDEN') {
            const duration = args[0];
            const endProgress = args[1];
            if (endProgress === 0) {
                const overview = Main.overview;
                overview._shown = false;
                overview._visibleTarget = false;
                overview._overview.controls.gestureEnd(endProgress, duration, () => {
                    overview._visible = false;
                    overview._animationInProgress = false;
                    overview._syncGrab();
                });
                return false;
            }
            Main.overview._gestureUpdate(this, endProgress);
        }
        return _origTrackerEmit.call(this, name, ...args);
    };

    // Ease toward the finger position on the frame clock instead of jumping per event.
    _controls = Main.overview._overview.controls;
    const adjustment = _controls._stateAdjustment;
    _smoothTimeline = new Clutter.Timeline({ actor: _controls, duration: 1000, repeat_count: -1 });
    _smoothTimeline.connect('new-frame', timeline => {
        if (!adjustment.gestureInProgress) {
            timeline.stop();
            return;
        }
        const diff = _smoothTarget - adjustment.value;
        if (Math.abs(diff) < 0.001) {
            adjustment.value = _smoothTarget;
            _smoothStep = 0;
            timeline.stop();
            return;
        }
        _smoothStep = diff * (1 - Math.exp(-timeline.get_delta() / SWIPE_SMOOTHING_MS));
        adjustment.value += _smoothStep;
    });
    _controls.gestureProgress = progress => {
        _smoothTarget = progress;
        if (!_smoothTimeline.is_playing())
            _smoothTimeline.start();
    };

    // Stock release duration follows lift-off velocity down to 100ms; keep its speed in range.
    const origGestureEnd = _controls.gestureEnd;
    _controls.gestureEnd = function (target, duration, onComplete) {
        const remaining = target - adjustment.value;
        const distance = Math.abs(remaining);
        if (distance <= 0.001) {
            origGestureEnd.call(this, target, duration, onComplete);
            return;
        }
        duration = Math.max(RELEASE_MIN_MS,
            Math.clamp(duration, distance * RELEASE_FASTEST_MS, distance * RELEASE_SLOWEST_MS));
        origGestureEnd.call(this, target, duration, onComplete);

        // Stock EASE_OUT_CUBIC bursts at 3x speed. Snapping back or releasing a still finger
        // starts from rest; continuing the swipe keeps a gentler ease-out.
        const mode = _smoothStep * remaining > 0
            ? Clutter.AnimationMode.EASE_OUT_QUAD
            : Clutter.AnimationMode.EASE_IN_OUT_QUAD;
        adjustment.get_transition('value')?.set_progress_mode(mode);
        _smoothStep = 0;
    };
}

export function enable() {
    if (_injections || _overviewHiddenId)
        return;

    // Patching mid-animation would mix patched and unpatched geometry. An interrupted
    // hide also emits 'hidden', but leaves _shown set.
    if (Main.overview.visible) {
        _overviewHiddenId = Main.overview.connect('hidden', () => {
            if (Main.overview._shown)
                return;
            Main.overview.disconnect(_overviewHiddenId);
            _overviewHiddenId = 0;
            applyPatches();
        });
    } else {
        applyPatches();
    }
}

export function disable() {
    if (_overviewHiddenId) {
        Main.overview.disconnect(_overviewHiddenId);
        _overviewHiddenId = 0;
    }

    if (_controlsLayout)
        _controlsLayout._computeWorkspacesBoxForState = _origComputeBox;
    _injections?.clear();
    _injections = null;
    restoreLiveWorkspaces();

    _smoothTimeline?.stop();
    delete _controls?.gestureProgress;
    delete _controls?.gestureEnd;
    delete _touchpadGesture?.emit;
    if (_swipeTracker && _origTrackerEmit)
        _swipeTracker.emit = _origTrackerEmit;

    _smoothTimeline = null;
    _controls = null;
    _touchpadGesture = null;
    _swipeTracker = null;
    _origTrackerEmit = null;
    _controlsLayout = null;
    _origComputeBox = null;
}
