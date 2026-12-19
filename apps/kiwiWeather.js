// SPDX-License-Identifier: GPL-3.0-or-later
// Shows the Kiwi Weather app's weather in GNOME Shell, the way GNOME Shell shows GNOME Weather's:
// a top bar button (icon and temperature) and the next five hours in the date menu. The app
// publishes both on D-Bus while it runs, and its own preferences decide which ones show.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

// Clutter.ClickGesture replaced Clutter.ClickAction in GNOME 49.
const SHELL_HAS_CLICK_GESTURE = parseInt(Config.PACKAGE_VERSION) >= 49;

const BUS_NAME = 'com.github.KiwiWeather';
const OBJECT_PATH = '/com/github/KiwiWeather';
const IFACE = 'com.github.KiwiWeather.ShellIntegration';
const IFACE_XML = `<node><interface name="${IFACE}">
    <property name="Forecast" type="s" access="read"/>
    <method name="SetExtensionActive"><arg name="active" type="b" direction="in"/></method>
    <signal name="Ready"/>
</interface></node>`;

let button = null;
let buttonIcon = null;
let buttonLabel = null;
let section = null;
let titleLabel = null;
let placeLabel = null;
let grid = null;
let weatherItem = null;
let weatherItemShowId = 0;
let proxy = null;
let proxySignals = [];
let cancellable = null;
let interfaceSettings = null;

function openApp() {
    Gio.DBus.session.call(BUS_NAME, OBJECT_PATH, 'org.freedesktop.Application', 'Activate',
        new GLib.Variant('(a{sv})', [{}]), null, Gio.DBusCallFlags.NONE, -1, null, null);
    Main.overview.hide();
    Main.panel.closeCalendar();
}

// A sandboxed app can't ask GNOME Shell about extensions, so tell it. Older apps ignore this.
function announce(active) {
    Gio.DBus.session.call(BUS_NAME, OBJECT_PATH, IFACE, 'SetExtensionActive',
        new GLib.Variant('(b)', [active]), null, Gio.DBusCallFlags.NO_AUTO_START, -1, null, null);
}

function formatHour(hour) {
    if (interfaceSettings.get_string('clock-format') === '12h')
        return `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;
    return `${String(hour).padStart(2, '0')}:00`;
}

function sync() {
    // The cached property is dropped when the app quits
    const json = proxy.get_cached_property('Forecast')?.unpack();
    const data = json ? JSON.parse(json) : null;

    button.visible = button.container.visible = data?.top_bar === true;
    if (button.visible) {
        buttonIcon.icon_name = data.current.icon;
        buttonLabel.text = data.current.temperature;
    }

    section.visible = data?.date_menu === true && data.hours.length > 0;
    weatherItem.visible = !section.visible && weatherItem._weatherClient.available;
    if (!section.visible)
        return;

    titleLabel.text = data.title;
    placeLabel.text = data.place;
    grid.destroy_all_children();
    const layout = grid.layout_manager;
    data.hours.forEach((hour, col) => {
        const time = new St.Label({
            style_class: 'weather-forecast-time',
            text: formatHour(hour.hour),
            x_align: Clutter.ActorAlign.CENTER,
        });
        const value = new St.Label({
            style_class: 'weather-forecast-temp',
            text: hour.value,
            x_align: Clutter.ActorAlign.CENTER,
        });
        time.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        value.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        layout.attach(time, col, 0, 1, 1);
        layout.attach(new St.Icon({
            style_class: 'weather-forecast-icon',
            icon_name: hour.icon,
            x_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        }), col, 1, 1, 1);
        layout.attach(value, col, 2, 1, 1);
    });
}

// One button with icon and label, just left of the system icons
function buildButton() {
    button = new PanelMenu.Button(0.5, 'Kiwi Weather', true);
    const box = new St.BoxLayout({style_class: 'panel-status-indicators-box'});
    buttonIcon = new St.Icon({style_class: 'system-status-icon'});
    buttonLabel = new St.Label({y_align: Clutter.ActorAlign.CENTER});
    box.add_child(buttonIcon);
    box.add_child(buttonLabel);
    button.add_child(box);
    // A menu-less panel button has no click handling of its own
    const click = SHELL_HAS_CLICK_GESTURE ? new Clutter.ClickGesture() : new Clutter.ClickAction();
    click.connect(SHELL_HAS_CLICK_GESTURE ? 'recognize' : 'clicked', openApp);
    button.add_action(click);
    button.visible = false;
    const index = Main.panel._rightBox.get_children().indexOf(Main.panel.statusArea.quickSettings.container);
    Main.panel.addToStatusArea('kiwiWeather', button, Math.max(index, 0), 'right');
    button.container.visible = false;
}

// Same structure and style classes as GNOME's own weather section, so it looks native
function buildSection() {
    section = new St.Button({
        style_class: 'weather-button',
        can_focus: true,
        x_expand: true,
        visible: false,
        accessible_name: 'Kiwi Weather',
    });
    section.connect('clicked', openApp);
    const box = new St.BoxLayout({
        style_class: 'weather-box',
        orientation: Clutter.Orientation.VERTICAL,
        x_expand: true,
    });
    section.child = box;
    const header = new St.BoxLayout({style_class: 'weather-header-box'});
    titleLabel = new St.Label({
        style_class: 'weather-header',
        x_expand: true,
        x_align: Clutter.ActorAlign.START,
        y_align: Clutter.ActorAlign.END,
    });
    placeLabel = new St.Label({
        style_class: 'weather-header location',
        x_align: Clutter.ActorAlign.END,
        y_align: Clutter.ActorAlign.END,
    });
    header.add_child(titleLabel);
    header.add_child(placeLabel);
    box.add_child(header);
    const layout = new Clutter.GridLayout({orientation: Clutter.Orientation.VERTICAL});
    grid = new St.Widget({style_class: 'weather-grid', layout_manager: layout});
    layout.hookup_style(grid);
    box.add_child(grid);
    weatherItem.get_parent().insert_child_above(section, weatherItem);
}

export function enable() {
    if (section)
        return;

    weatherItem = Main.panel.statusArea.dateMenu._weatherItem;
    interfaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    buildButton();
    buildSection();
    // GNOME's section shows itself again whenever its own weather client changes
    weatherItemShowId = weatherItem.connect('show', () => {
        if (section.visible)
            weatherItem.hide();
    });

    cancellable = new Gio.Cancellable();
    const info = Gio.DBusNodeInfo.new_for_xml(IFACE_XML).lookup_interface(IFACE);
    Gio.DBusProxy.new(Gio.DBus.session, Gio.DBusProxyFlags.DO_NOT_AUTO_START, info,
        BUS_NAME, OBJECT_PATH, IFACE, cancellable, (_source, result) => {
            try {
                proxy = Gio.DBusProxy.new_finish(result);
            } catch (e) {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    logError(e, 'Kiwi Weather');
                return;
            }
            proxySignals = [
                proxy.connect('g-properties-changed', sync),
                proxy.connect('notify::g-name-owner', sync),
                // The app started after us
                proxy.connect('g-signal', (_proxy, _sender, signal) => {
                    if (signal === 'Ready')
                        announce(true);
                }),
            ];
            if (proxy.g_name_owner)
                announce(true);
            sync();
        });
}

export function disable() {
    cancellable?.cancel();
    if (proxy?.g_name_owner)
        announce(false);
    proxySignals.forEach(id => proxy.disconnect(id));
    if (weatherItemShowId)
        weatherItem.disconnect(weatherItemShowId);
    section?.destroy();
    button?.destroy();
    if (weatherItem)
        weatherItem.visible = weatherItem._weatherClient.available;

    button = buttonIcon = buttonLabel = null;
    section = titleLabel = placeLabel = grid = null;
    weatherItem = null;
    weatherItemShowId = 0;
    proxy = null;
    proxySignals = [];
    cancellable = null;
    interfaceSettings = null;
}
