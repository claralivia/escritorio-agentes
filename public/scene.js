(function (global) {
  var DESK_W = 64;
  var DESK_H = 58;
  var ROOM_W = 144;
  var TOP_H = 40;
  var BOTTOM_PAD = 30;
  var WALL = 6;
  var PERSON_H = 42;
  var SPEED = 40;

  var WALL_COLOR = '#1c2350';
  var HALL_COLOR = '#cfd6ea';
  var SKINS = ['#f6d7b8', '#f2c9a0', '#d9a273', '#a8714a', '#7a4a2e'];
  var HAIRS = ['#2b1d12', '#5a3a1e', '#c9912c', '#1b1b1b', '#8a2f1d', '#e0b45a', '#6b3fa0'];
  var STYLES = ['long', 'bob', 'bun', 'pony', 'curly'];
  var TOPS = ['#2f5cff', '#08c8e6', '#14b8a6', '#ff5c3a', '#f5b301', '#12b981', '#8b5cf6', '#ec4899', '#f97316', '#64748b'];
  var BOTTOMS = ['#26305f', '#3b3f6b', '#5b4636', '#2f4f4f', '#4a2f5a'];
  var CODE_COLORS = ['#7fdcea', '#f5b301', '#ff9db1', '#a5f3c0', '#c4b5fd'];
  var CONFETTI = ['#f5b301', '#ff5c3a', '#08c8e6', '#12b981', '#ec4899'];
  var THEMES = {
    wood: { wall: '#f1e3d3', base: '#c9a27a', alt: '#bb9269', trim: '#8a6a4a' },
    carpet: { wall: '#dfe4f7', base: '#8d9bd0', alt: '#8393c9', trim: '#5a67a8' },
    tiles: { wall: '#e6f3f7', base: '#e8edf6', alt: '#d6deee', trim: '#9aa7c4' },
    green: { wall: '#e1f2e8', base: '#9fd1b4', alt: '#93c8aa', trim: '#5f9a7b' }
  };
  var FRAMES = [['#ff9db1', '#ffd6e0'], ['#7fdcea', '#d7f5fb'], ['#f5b301', '#ffe9a6'], ['#a5f3c0', '#dcfae8']];

  var overrides = {};
  var effects = [];
  var actors = {};
  var actorLay = null;
  var lastT = 0;

  function hash(text) {
    var h = 0;
    for (var i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) >>> 0;
    return h;
  }

  function setCharacters(map) {
    overrides = map || {};
  }

  function sendEnvelope(from, to) {
    effects.push({ from: from, to: to, t0: performance.now() });
  }

  function look(id) {
    var h = hash(id);
    var base = {
      skin: SKINS[h % SKINS.length],
      hair: HAIRS[(h >>> 3) % HAIRS.length],
      style: STYLES[(h >>> 6) % STYLES.length],
      top: id === 'claude' ? '#2f5cff' : TOPS[(h >>> 9) % TOPS.length],
      bottom: BOTTOMS[(h >>> 12) % BOTTOMS.length],
      glasses: (h >>> 15) % 3 === 0,
      skirt: (h >>> 17) % 2 === 0,
      gear: (h >>> 19) % 3
    };
    var o = overrides[id];
    if (!o) return base;
    Object.keys(o).forEach(function (key) {
      if (o[key] !== undefined && o[key] !== null) base[key] = o[key];
    });
    return base;
  }

  function deskCols(room) {
    return room.agents.length > 1 ? 2 : 1;
  }

  function layout(rooms, perRow) {
    var out = { rooms: [], w: 0, h: 0 };
    var cols = Math.max(1, Math.min(perRow, rooms.length));
    out.w = cols * ROOM_W + (cols + 1) * WALL;
    var y = WALL;
    for (var start = 0; start < rooms.length; start += perRow) {
      var row = rooms.slice(start, start + perRow);
      var maxRows = 1;
      row.forEach(function (room) {
        maxRows = Math.max(maxRows, Math.ceil(room.agents.length / deskCols(room)));
      });
      var rh = TOP_H + maxRows * DESK_H + BOTTOM_PAD;
      row.forEach(function (room, c) {
        var rx = WALL + c * (ROOM_W + WALL);
        var dc = deskCols(room);
        var lastLine = Math.ceil(room.agents.length / dc) - 1;
        var seats = room.agents.map(function (id, i) {
          var col = i % dc;
          var line = Math.floor(i / dc);
          var sx = dc === 1 ? rx + 10 : rx + 8 + col * DESK_W;
          var sy = y + TOP_H + line * DESK_H;
          return {
            id: id, x: sx, y: sy, w: DESK_W, h: DESK_H,
            stand: { x: sx + 2, y: sy + 6 },
            sit: { x: sx + 2, y: sy + 12 },
            canRoam: line === lastLine
          };
        });
        out.rooms.push({
          id: room.id, name: room.name, theme: room.theme, x: rx, y: y, w: ROOM_W, h: rh,
          seats: seats, col: c, rowIndex: Math.floor(start / perRow), dc: dc,
          aisleTop: y + rh - 8 - PERSON_H
        });
      });
      y += rh + WALL;
    }
    out.h = y;
    return out;
  }

  function seatMap(lay) {
    if (lay.__map) return lay.__map;
    var m = {};
    lay.rooms.forEach(function (room) {
      room.seats.forEach(function (s) { m[s.id] = { seat: s, room: room }; });
    });
    lay.__map = m;
    return m;
  }

  function near(a, p) {
    return Math.abs(a.x - p.x) < 0.6 && Math.abs(a.y - p.y) < 0.6;
  }

  function route(from, to, aisleTop) {
    var pts = [];
    var cx = from.x;
    if (Math.abs(from.y - aisleTop) > 1) {
      pts.push({ x: from.x, y: aisleTop });
    }
    if (Math.abs(to.x - cx) > 0.5) pts.push({ x: to.x, y: aisleTop });
    if (Math.abs(to.y - aisleTop) > 0.5) pts.push({ x: to.x, y: to.y });
    return pts;
  }

  function pickRoam(lay, info) {
    var peers = lay.rooms.filter(function (r) {
      return r.rowIndex === info.room.rowIndex && r.id !== info.room.id;
    });
    var room = info.room;
    if (peers.length && Math.random() < 0.3) room = peers[Math.floor(Math.random() * peers.length)];
    return { x: room.x + 6 + Math.random() * (ROOM_W - 30), y: room.aisleTop };
  }

  function update(lay, agents, nowMs) {
    if (actorLay !== lay) {
      actors = {};
      actorLay = lay;
    }
    var dt = lastT ? Math.min(0.1, Math.max(0, (nowMs - lastT) / 1000)) : 0;
    lastT = nowMs;
    var map = seatMap(lay);
    Object.keys(map).forEach(function (id) {
      var agent = agents[id];
      if (!agent) return;
      var info = map[id];
      var wantSit = agent.status === 'working';
      var home = wantSit ? info.seat.sit : info.seat.stand;
      var a = actors[id];
      if (!a) {
        a = actors[id] = {
          x: home.x, y: home.y, phase: 'home', path: [], wait: 0, moving: false,
          roamIn: 5 + Math.random() * 20, sipUntil: 0, nextSip: nowMs + 4000 + Math.random() * 12000
        };
      }
      a.moving = false;

      if (agent.status !== 'idle' && (a.phase === 'out' || a.phase === 'stay')) {
        a.phase = 'back';
        a.path = route(a, home, info.room.aisleTop);
      }

      if (a.phase === 'home') {
        if (!near(a, home)) {
          a.x = home.x;
          a.y = home.y;
        }
        if (agent.status === 'idle' && info.seat.canRoam) {
          a.roamIn -= dt;
          if (a.roamIn <= 0) {
            var target = pickRoam(lay, info);
            a.path = route(a, target, info.room.aisleTop);
            a.phase = 'out';
          }
        }
      } else if (a.phase === 'stay') {
        a.wait -= dt;
        if (a.wait <= 0) {
          a.phase = 'back';
          a.path = route(a, home, info.room.aisleTop);
        }
      }

      if ((a.phase === 'out' || a.phase === 'back') && dt > 0) {
        var step = SPEED * dt;
        while (step > 0 && a.path.length) {
          var p = a.path[0];
          var dx = p.x - a.x;
          var dy = p.y - a.y;
          var dist = Math.sqrt(dx * dx + dy * dy);
          a.moving = true;
          if (dist <= step) {
            a.x = p.x;
            a.y = p.y;
            a.path.shift();
            step -= dist;
          } else {
            a.x += dx / dist * step;
            a.y += dy / dist * step;
            step = 0;
          }
        }
        if (!a.path.length) {
          if (a.phase === 'out') {
            a.phase = 'stay';
            a.wait = 3 + Math.random() * 6;
          } else {
            a.phase = 'home';
            a.roamIn = 12 + Math.random() * 25;
            a.x = home.x;
            a.y = home.y;
          }
        }
      }

      if (nowMs > a.nextSip) {
        a.sipUntil = nowMs + 1800;
        a.nextSip = nowMs + 9000 + Math.random() * 16000;
      }
    });
  }

  function rectOf(id) {
    var a = actors[id];
    if (!a) return null;
    return { x: a.x + 9 - 32, y: a.y - 6, w: 64, h: 52 };
  }

  function daylight(h) {
    if (h >= 7.5 && h <= 17.5) return 1;
    if (h >= 19.5 || h <= 5.5) return 0;
    if (h > 17.5) return (19.5 - h) / 2;
    return (h - 5.5) / 2;
  }

  function mix(a, b, t) {
    function p(hex) { return [1, 3, 5].map(function (i) { return parseInt(hex.slice(i, i + 2), 16); }); }
    var x = p(a);
    var y = p(b);
    return 'rgb(' + [0, 1, 2].map(function (i) { return Math.round(x[i] + (y[i] - x[i]) * t); }).join(',') + ')';
  }

  function draw(ctx, lay, agents, time, opts) {
    opts = opts || {};
    update(lay, agents, time);
    var frame = opts.reduceMotion ? 0 : Math.floor(time / 260);
    var walkStep = opts.reduceMotion ? 0 : Math.floor(time / 150) % 2;
    var now = opts.now || new Date();
    var hour = opts.hour != null ? opts.hour : now.getHours() + now.getMinutes() / 60;
    var day = daylight(hour);

    function R(x, y, w, h, color) {
      ctx.fillStyle = color;
      ctx.fillRect(Math.round(x), Math.round(y), w, h);
    }

    function dot(x, y, color) { R(x, y, 1, 1, color); }

    function line(x0, y0, x1, y1, color) {
      var n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
      for (var i = 0; i <= n; i += 1) dot(Math.round(x0 + (x1 - x0) * i / n), Math.round(y0 + (y1 - y0) * i / n), color);
    }

    function floor(room) {
      var t = THEMES[room.theme] || THEMES.tiles;
      var y0 = room.y + TOP_H;
      var fh = room.h - TOP_H;
      R(room.x, y0, room.w, fh, t.base);
      var x;
      var y;
      if (room.theme === 'wood') {
        for (y = 0; y < fh; y += 6) {
          R(room.x, y0 + y, room.w, 1, t.alt);
          for (x = (y / 6) % 2 ? 20 : 50; x < room.w; x += 56) R(room.x + x, y0 + y, 1, 6, t.alt);
        }
      } else if (room.theme === 'tiles') {
        for (y = 0; y < fh; y += 8) {
          for (x = 0; x < room.w; x += 8) {
            if (((x + y) / 8) % 2) R(room.x + x, y0 + y, 8, 8, t.alt);
          }
        }
      } else {
        for (y = 0; y < fh; y += 4) {
          for (x = (y / 4) % 2 ? 2 : 0; x < room.w; x += 4) R(room.x + x, y0 + y, 1, 1, t.alt);
        }
      }
    }

    function windowAt(wx, wy, seed) {
      R(wx - 1, wy, 30, 18, '#ffffff');
      R(wx + 1, wy + 2, 26, 14, mix('#141a45', '#9fdcf0', day));
      R(wx + 1, wy + 2, 26, 5, mix('#1b2250', '#c7eefa', day));
      if (day < 0.55) {
        for (var i = 0; i < 6; i += 1) {
          if ((i + seed) % 2 === 0) dot(wx + 3 + (i * 7 + seed * 3) % 22, wy + 3 + (i * 5 + seed) % 11, '#ffffff');
        }
        R(wx + 20, wy + 4, 4, 4, '#fff7c2');
        R(wx + 22, wy + 4, 2, 3, mix('#1b2250', '#c7eefa', day));
      } else if (day < 0.9) {
        R(wx + 1, wy + 11, 26, 5, 'rgba(244,162,97,.55)');
      } else {
        R(wx + 4, wy + 5, 7, 2, 'rgba(255,255,255,.8)');
        R(wx + 15, wy + 8, 8, 2, 'rgba(255,255,255,.7)');
      }
      R(wx + 13, wy + 2, 2, 14, '#ffffff');
      R(wx + 1, wy + 8, 26, 1, '#ffffff');
    }

    function clock(cx, cy) {
      R(cx, cy, 10, 10, '#ffffff');
      R(cx + 1, cy + 1, 8, 8, '#f4f6fb');
      R(cx, cy, 10, 1, '#5a6280');
      R(cx, cy + 9, 10, 1, '#5a6280');
      R(cx, cy, 1, 10, '#5a6280');
      R(cx + 9, cy, 1, 10, '#5a6280');
      var minutes = now.getMinutes();
      var hours = (now.getHours() % 12) + minutes / 60;
      var ma = minutes / 60 * Math.PI * 2;
      var ha = hours / 12 * Math.PI * 2;
      line(cx + 5, cy + 5, cx + 5 + Math.round(Math.sin(ma) * 3.5), cy + 5 - Math.round(Math.cos(ma) * 3.5), '#1c2350');
      line(cx + 5, cy + 5, cx + 5 + Math.round(Math.sin(ha) * 2), cy + 5 - Math.round(Math.cos(ha) * 2), '#ff5c3a');
    }

    function picture(x, y, seed) {
      var c = FRAMES[seed % FRAMES.length];
      R(x, y, 10, 10, '#8a6a4a');
      R(x + 1, y + 1, 8, 8, c[1]);
      R(x + 2, y + 5, 6, 3, c[0]);
      R(x + 5, y + 2, 2, 2, '#ffffff');
    }

    function backWall(room) {
      var t = THEMES[room.theme] || THEMES.tiles;
      R(room.x, room.y, room.w, TOP_H - 4, t.wall);
      R(room.x, room.y + TOP_H - 4, room.w, 4, t.trim);
      R(room.x, room.y, room.w, 2, 'rgba(255,255,255,.55)');
      windowAt(room.x + 10, room.y + 14, hash(room.id) % 5);
      windowAt(room.x + room.w - 38, room.y + 14, hash(room.id + 'b') % 5);
      clock(room.x + 98, room.y + 3);
      picture(room.x + 116, room.y + 2, hash(room.id));
    }

    function plant(x, y) {
      R(x + 1, y + 11, 8, 6, '#a8553a');
      R(x + 1, y + 11, 8, 1, '#c46d4e');
      R(x + 2, y + 2, 6, 9, '#2f9e5e');
      R(x - 1, y + 5, 4, 5, '#3cbf73');
      R(x + 7, y + 4, 4, 5, '#3cbf73');
      R(x + 3, y, 3, 4, '#45c97c');
    }

    function whiteboard(x, y, w, kind) {
      R(x - 1, y - 1, w + 2, 20, '#8a8fa8');
      R(x, y, w, 18, '#ffffff');
      var i;
      if (kind === 'check') {
        for (i = 0; i < 3; i += 1) {
          R(x + 3, y + 3 + i * 5, 2, 2, '#12b981');
          R(x + 8, y + 3 + i * 5, 14 + i * 5, 2, '#c8cde0');
        }
      } else if (kind === 'kanban') {
        for (i = 0; i < 3; i += 1) {
          R(x + 3 + i * 14, y + 2, 12, 1, '#2f5cff');
          R(x + 4 + i * 14, y + 5, 5, 4, i === 1 ? '#ffe27a' : '#ffb4c0');
          R(x + 4 + i * 14, y + 11, 5, 4, i === 2 ? '#a5f3c0' : '#ffe27a');
        }
      } else {
        R(x + 4, y + 5, 36, 1, '#2f5cff');
        R(x + 12, y + 5, 1, 8, '#ff5c3a');
        R(x + 12, y + 12, 20, 1, '#ff5c3a');
        R(x + 3, y + 4, 3, 3, '#2f5cff');
        R(x + 38, y + 4, 3, 3, '#2f5cff');
        R(x + 31, y + 11, 3, 3, '#12b981');
      }
    }

    function rack(x, y) {
      R(x, y, 16, 22, '#20264a');
      for (var i = 0; i < 4; i += 1) {
        R(x + 2, y + 2 + i * 5, 12, 3, '#3a4170');
        R(x + 11, y + 3 + i * 5, 2, 1, (frame + i) % 4 === 0 ? '#f5b301' : '#12b981');
      }
    }

    function bookshelf(x, y, w) {
      R(x, y, w, 20, '#8a6a4a');
      R(x + 1, y + 1, w - 2, 8, '#6b4f36');
      R(x + 1, y + 11, w - 2, 8, '#6b4f36');
      var colors = ['#ff5c3a', '#2f5cff', '#f5b301', '#12b981', '#8b5cf6'];
      for (var i = 0; i < w - 4; i += 4) {
        R(x + 2 + i, y + 2, 3, 7, colors[(i / 4) % 5]);
        R(x + 2 + i, y + 12, 3, 7 - (i % 3), colors[(i / 4 + 2) % 5]);
      }
    }

    function cabinet(x, y) {
      R(x, y, 16, 22, '#9aa3bd');
      for (var i = 0; i < 3; i += 1) {
        R(x + 1, y + 1 + i * 7, 14, 6, '#b6bed6');
        R(x + 6, y + 3 + i * 7, 4, 1, '#5a6280');
      }
    }

    function sofa(x, y) {
      R(x, y, 44, 12, '#ff9a86');
      R(x, y + 10, 44, 10, '#ff7d66');
      R(x - 3, y + 6, 6, 14, '#e8604a');
      R(x + 41, y + 6, 6, 14, '#e8604a');
      R(x + 4, y + 12, 36, 2, '#ffb0a0');
    }

    function cooler(x, y) {
      R(x + 2, y, 10, 9, '#9fdcf0');
      R(x + 2, y, 10, 2, '#c7eefa');
      R(x, y + 9, 14, 14, '#dfe4f7');
      R(x + 5, y + 13, 4, 2, '#5a67a8');
    }

    function coffee(x, y) {
      R(x, y + 8, 26, 12, '#8e5f38');
      R(x, y + 8, 26, 2, '#b98355');
      R(x + 3, y, 11, 10, '#3a3f5c');
      R(x + 5, y + 2, 7, 4, '#20264a');
      R(x + 6, y + 6, 5, 2, '#ff5c3a');
      R(x + 17, y + 3, 6, 5, '#ffffff');
      R(x + 22, y + 4, 2, 3, '#ffffff');
      if (!opts.reduceMotion) {
        R(x + 18, y + 1 - (frame % 3), 1, 2, 'rgba(255,255,255,.6)');
        R(x + 20, y - (frame % 3), 1, 2, 'rgba(255,255,255,.45)');
      }
    }

    function table(x, y) {
      R(x, y, 26, 10, '#a67143');
      R(x, y, 26, 2, '#c78f5b');
      R(x + 2, y + 10, 3, 5, '#6b4423');
      R(x + 21, y + 10, 3, 5, '#6b4423');
      R(x + 9, y - 3, 5, 3, '#ffffff');
    }

    function rug(x, y, w, h, color) {
      R(x, y, w, h, color);
      R(x + 2, y + 2, w - 4, h - 4, 'rgba(255,255,255,.22)');
    }

    function cat(x, y) {
      R(x, y + 3, 12, 6, '#f2b866');
      R(x + 1, y + 2, 10, 2, '#f7c97f');
      R(x - 2, y + 4, 4, 5, '#f2b866');
      R(x - 2, y + 3, 1, 2, '#d9923a');
      R(x - 1, y + 2, 1, 1, '#d9923a');
      R(x + 10, y + 5, 4, 2, '#d9923a');
      R(x + 3, y + 5, 2, 1, '#d9923a');
      R(x + 7, y + 5, 2, 1, '#d9923a');
      if (!opts.reduceMotion) {
        var t = Math.floor(time / 900) % 3;
        R(x - 3 + t * 2, y - 2 - t * 2, 2, 1, '#ffffff');
        R(x - 2 + t * 2, y - 1 - t * 2, 1, 1, '#ffffff');
        R(x - 3 + t * 2, y - t * 2, 2, 1, '#ffffff');
      }
    }

    function wallDecor(room) {
      var cx = room.x + 48;
      var cy = room.y + 15;
      if (room.id === 'qualidade') whiteboard(cx, cy, 44, 'check');
      else if (room.id === 'git') whiteboard(cx, cy, 44, 'branch');
      else if (room.id === 'planejamento') whiteboard(cx, cy, 44, 'kanban');
      else if (room.id === 'dev') {
        rack(room.x + 52, room.y + 13);
        rack(room.x + 72, room.y + 13);
      } else if (room.id === 'suporte') cabinet(room.x + 56, room.y + 13);
      else bookshelf(room.x + 48, room.y + 14, 48);
    }

    function floorDecor(room) {
      var free = room.dc === 1;
      var oddSlot = room.dc === 2 && room.seats.length % 2 === 1;
      var sx = room.x + 8 + DESK_W;
      var sy = room.seats.length ? room.seats[room.seats.length - 1].y : room.y + TOP_H;
      if (free) {
        rug(room.x + 80, room.y + TOP_H + 8, 54, 38, 'rgba(47,92,255,.28)');
        if (room.id === 'recepcao') {
          sofa(room.x + 86, room.y + TOP_H + 14);
          table(room.x + 94, room.y + TOP_H + 40);
          cooler(room.x + 120, room.y + TOP_H - 20);
          cat(room.x + 124, room.y + TOP_H + 44);
        } else if (room.id === 'suporte') {
          plant(room.x + 120, room.y + TOP_H + 4);
          coffee(room.x + 92, room.y + TOP_H + 4);
          table(room.x + 90, room.y + TOP_H + 34);
        } else {
          plant(room.x + 120, room.y + TOP_H + 4);
          table(room.x + 90, room.y + TOP_H + 26);
        }
        return;
      }
      if (oddSlot) {
        rug(sx + 4, sy + 10, 50, 34, 'rgba(255,255,255,.3)');
        plant(sx + 40, sy + 22);
        plant(sx + 6, sy + 8);
        table(sx + 12, sy + 28);
      }
    }

    function screenInfo(agent) {
      var status = agent.status;
      if (status === 'working') return { bg: '#10183f', lines: true };
      if (status === 'waiting') return { bg: '#f5b301', mark: '!' };
      if (status === 'done') return { bg: '#12b981', mark: 'ok' };
      return { bg: '#0e1330', saver: true };
    }

    function screenContent(sx, sy, sw, sh, agent, h) {
      var info = screenInfo(agent);
      R(sx, sy, sw, sh, info.bg);
      var i;
      if (info.lines) {
        R(sx, sy, sw, 2, '#2f5cff');
        for (i = 0; i < Math.floor((sh - 3) / 3); i += 1) {
          var seed = (i * 7 + Math.floor(frame / 2) * 3 + h) % 17;
          R(sx + 2 + (seed % 3) * 2, sy + 3 + i * 3, 4 + (seed % 11), 1, CODE_COLORS[seed % 5]);
        }
      } else if (info.mark === '!') {
        R(sx + sw / 2 - 1, sy + 2, 2, sh - 6, '#0e1330');
        R(sx + sw / 2 - 1, sy + sh - 3, 2, 2, '#0e1330');
      } else if (info.mark === 'ok') {
        R(sx + sw / 2 - 4, sy + sh / 2, 2, 2, '#0e1330');
        R(sx + sw / 2 - 2, sy + sh / 2 + 2, 2, 2, '#0e1330');
        R(sx + sw / 2, sy + sh / 2, 2, 2, '#0e1330');
        R(sx + sw / 2 + 2, sy + sh / 2 - 2, 2, 2, '#0e1330');
      } else {
        R(sx + 3 + (frame % 8) * 2, sy + 3 + ((frame >> 1) % 4) * 2, 2, 2, '#2f5cff');
        R(sx + sw - 5, sy + sh - 3, 3, 1, '#262f63');
      }
    }

    function chair(s) {
      var px = s.x + 2;
      R(px - 2, s.y + 20, 3, 18, '#3a3f5c');
      R(px + 1, s.y + 37, 16, 3, '#3a3f5c');
      R(px + 8, s.y + 40, 2, 7, '#2a2f55');
      R(px + 3, s.y + 47, 12, 2, '#2a2f55');
    }

    function deskAt(x0, y0, agent, h) {
      var variant = h % 3;
      var active = agent.status === 'working';
      R(x0 + 22, y0 + 34, 40, 7, '#b98355');
      R(x0 + 22, y0 + 34, 40, 1, '#d39b69');
      R(x0 + 22, y0 + 41, 40, 10, '#8e5f38');
      R(x0 + 44, y0 + 43, 16, 7, '#7a4f2d');
      R(x0 + 51, y0 + 46, 2, 1, '#e2c9a1');
      R(x0 + 24, y0 + 51, 3, 5, '#6b4423');
      R(x0 + 57, y0 + 51, 3, 5, '#6b4423');
      R(x0 + 22, y0 + 56, 40, 1, 'rgba(14,19,48,.14)');

      if (variant === 0) {
        R(x0 + 30, y0 + 15, 26, 18, '#20264a');
        screenContent(x0 + 32, y0 + 17, 22, 13, agent, h);
        R(x0 + 41, y0 + 31, 4, 3, '#3a3f5c');
        R(x0 + 37, y0 + 33, 12, 1, '#3a3f5c');
      } else if (variant === 1) {
        R(x0 + 33, y0 + 21, 20, 12, '#20264a');
        screenContent(x0 + 34, y0 + 22, 18, 10, agent, h);
        R(x0 + 31, y0 + 33, 24, 2, '#c9cfe0');
      } else {
        R(x0 + 26, y0 + 17, 34, 15, '#20264a');
        screenContent(x0 + 27, y0 + 18, 32, 11, agent, h);
        R(x0 + 41, y0 + 32, 4, 2, '#3a3f5c');
        R(x0 + 37, y0 + 33, 12, 1, '#3a3f5c');
      }
      R(x0 + 31, y0 + 16, 4, 4, '#ffe27a');
      R(x0 + 33, y0 + 35, 18, 3, '#e5e9f5');
      for (var k = 0; k < 6; k += 1) R(x0 + 34 + k * 3, y0 + 36, 2, 1, '#aab2cc');
      R(x0 + 53, y0 + 36, 3, 2, '#e5e9f5');
      R(x0 + 58, y0 + 29, 4, 5, '#ffffff');
      R(x0 + 61, y0 + 30, 1, 3, '#ffffff');
      if (active && !opts.reduceMotion) {
        R(x0 + 59, y0 + 26 - (frame % 3), 1, 2, 'rgba(255,255,255,.75)');
        R(x0 + 60, y0 + 24 - ((frame + 1) % 3), 1, 2, 'rgba(255,255,255,.55)');
      }
      R(x0 + 23, y0 + 23, 2, 11, '#3a3f5c');
      R(x0 + 22, y0 + 21, 7, 3, '#f5b301');
      var led = agent.status === 'working' ? '#08c8e6' : agent.status === 'waiting' ? '#f5b301' : agent.status === 'done' ? '#12b981' : '#5a6280';
      R(x0 + 54, y0 + 33, 2, 1, led);
    }

    function person(x, y, lk, pose, step) {
      var sit = pose === 'sit';
      var walk = pose === 'walk';
      var amp = walk ? 2 : 1;
      var i;
      if (!sit) R(x + 1, y + 41, 16, 2, 'rgba(14,19,48,.2)');
      if (lk.style === 'long') R(x + 1, y + 3, 16, sit ? 16 : 20, lk.hair);
      if (lk.style === 'bob') R(x + 1, y + 3, 16, 11, lk.hair);
      if (lk.style === 'curly') {
        R(x, y + 1, 18, 13, lk.hair);
        for (i = 0; i < 4; i += 1) R(x + 2 + i * 4, y + 14, 3, 2, lk.hair);
      }
      if (lk.style === 'pony') R(x + 14, y + 5, 4, sit ? 10 : 14, lk.hair);
      if (lk.style === 'bun') {
        R(x + 6, y - 4, 6, 4, lk.hair);
        R(x + 7, y - 5, 4, 1, lk.hair);
      }
      R(x + 7, y + 11, 4, 3, lk.skin);

      var lift = frame % 2 ? 0 : 2;
      if (pose === 'sit') {
        R(x + 14, y + 16 + lift, 12, 3, lk.top);
        R(x + 26, y + 16 + lift, 3, 3, lk.skin);
        R(x + 14, y + 20 - lift, 12, 3, lk.top);
        R(x + 26, y + 20 - lift, 3, 3, lk.skin);
      } else if (pose === 'cheer') {
        R(x - 1, y + 4, 3, 11, lk.top);
        R(x - 1, y + 2, 3, 3, lk.skin);
        R(x + 16, y + 4, 3, 11, lk.top);
        R(x + 16, y + 2, 3, 3, lk.skin);
      } else if (pose === 'wave') {
        R(x, y + 14, 3, 10, lk.top);
        R(x, y + 24, 3, 2, lk.skin);
        R(x + 16, y + 5, 3, 10, lk.top);
        R(x + 16 + (frame % 2), y + 3, 3, 3, lk.skin);
      } else if (pose === 'sip') {
        R(x, y + 14, 3, 10, lk.top);
        R(x, y + 24, 3, 2, lk.skin);
        R(x + 13, y + 10, 4, 5, lk.top);
        R(x + 12, y + 8, 3, 3, lk.skin);
        R(x + 13, y + 5, 5, 5, '#ffffff');
        R(x + 17, y + 6, 1, 3, '#ffffff');
      } else if (walk) {
        R(x, y + 14 + (step ? 0 : 2), 3, 10, lk.top);
        R(x, y + 24 + (step ? 0 : 2), 3, 2, lk.skin);
        R(x + 15, y + 14 + (step ? 2 : 0), 3, 10, lk.top);
        R(x + 15, y + 24 + (step ? 2 : 0), 3, 2, lk.skin);
      } else {
        R(x, y + 14, 3, 10, lk.top);
        R(x, y + 24, 3, 2, lk.skin);
        R(x + 15, y + 14, 3, 10, lk.top);
        R(x + 15, y + 24, 3, 2, lk.skin);
      }
      R(x + 3, y + 14, 12, sit ? 8 : 11, lk.top);
      R(x + 7, y + 14, 4, 1, lk.skin);
      R(x + 3, y + 14, 12, 1, 'rgba(255,255,255,.25)');
      if (lk.gear === 0) R(x + 6, y + 15, 6, 1, '#ffffff');
      else if (lk.gear === 1) R(x + 4, y + 18, 10, 1, 'rgba(14,19,48,.28)');
      else R(x + 8, y + 16, 2, 2, '#ffe27a');

      if (sit) {
        R(x + 3, y + 22, 13, 4, lk.bottom);
        R(x + 3, y + 26, 4, 11, lk.skirt ? lk.skin : lk.bottom);
        R(x + 2, y + 37, 6, 2, '#101531');
      } else if (lk.skirt) {
        R(x + 2, y + 25, 14, 6, lk.bottom);
        R(x + 5, y + 31, 3, 9 - step * amp, lk.skin);
        R(x + 10, y + 31, 3, 9 - (1 - step) * amp, lk.skin);
        R(x + 4, y + 40 - step * amp, 5, 2, '#101531');
        R(x + 9, y + 40 - (1 - step) * amp, 5, 2, '#101531');
      } else {
        R(x + 4, y + 25, 10, 6, lk.bottom);
        R(x + 4, y + 31, 4, 9 - step * amp, lk.bottom);
        R(x + 10, y + 31, 4, 9 - (1 - step) * amp, lk.bottom);
        R(x + 3, y + 40 - step * amp, 5, 2, '#101531');
        R(x + 10, y + 40 - (1 - step) * amp, 5, 2, '#101531');
      }

      R(x + 4, y + 1, 10, 10, lk.skin);
      R(x + 5, y, 8, 1, lk.skin);
      var blink = frame % 24 === 0;
      R(x + 6, y + (blink ? 7 : 6), 2, blink ? 1 : 2, '#1b1b1b');
      R(x + 10, y + (blink ? 7 : 6), 2, blink ? 1 : 2, '#1b1b1b');
      R(x + 5, y + 8, 2, 1, '#f4a6a0');
      R(x + 11, y + 8, 2, 1, '#f4a6a0');
      R(x + 8, y + 9, 2, 1, '#c0504d');
      if (lk.glasses) {
        R(x + 5, y + 5, 4, 1, '#1b1b1b');
        R(x + 5, y + 8, 4, 1, '#1b1b1b');
        R(x + 5, y + 5, 1, 4, '#1b1b1b');
        R(x + 8, y + 5, 1, 4, '#1b1b1b');
        R(x + 9, y + 5, 4, 1, '#1b1b1b');
        R(x + 9, y + 8, 4, 1, '#1b1b1b');
        R(x + 9, y + 5, 1, 4, '#1b1b1b');
        R(x + 12, y + 5, 1, 4, '#1b1b1b');
      }
      R(x + 4, y, 10, 3, lk.hair);
      R(x + 3, y + 1, 2, 7, lk.hair);
      R(x + 13, y + 1, 2, 7, lk.hair);
      R(x + 5, y + 3, 4, 1, lk.hair);
      if (lk.gear === 2) {
        R(x + 3, y + 8, 1, 2, '#f5b301');
        R(x + 14, y + 8, 1, 2, '#f5b301');
      }
    }

    function poseOf(a, agent) {
      if (a.moving) return 'walk';
      if (a.phase !== 'home') return time < a.sipUntil ? 'sip' : 'stand';
      if (agent.status === 'working') return 'sit';
      if (agent.status === 'waiting') return 'wave';
      if (agent.status === 'done') return 'cheer';
      return time < a.sipUntil ? 'sip' : 'stand';
    }

    function bracket(s) {
      var c = '#08c8e6';
      R(s.x, s.y, 8, 2, c); R(s.x, s.y, 2, 8, c);
      R(s.x + s.w - 8, s.y, 8, 2, c); R(s.x + s.w - 2, s.y, 2, 8, c);
      R(s.x, s.y + s.h - 2, 8, 2, c); R(s.x, s.y + s.h - 8, 2, 8, c);
      R(s.x + s.w - 8, s.y + s.h - 2, 8, 2, c); R(s.x + s.w - 2, s.y + s.h - 8, 2, 8, c);
    }

    function doors() {
      lay.rooms.forEach(function (room) {
        var left = lay.rooms.filter(function (o) {
          return o.rowIndex === room.rowIndex && o.col === room.col - 1;
        })[0];
        if (left) {
          R(room.x - WALL, room.y + room.h - 50, WALL, 44, HALL_COLOR);
          R(room.x - WALL, room.y + room.h - 52, WALL, 2, '#f5b301');
          R(room.x - WALL, room.y + room.h - 6, WALL, 1, 'rgba(14,19,48,.2)');
        }
        var up = lay.rooms.filter(function (o) {
          return o.rowIndex === room.rowIndex - 1 && o.col === room.col;
        })[0];
        if (up) {
          R(room.x + room.w / 2 - 10, room.y - WALL, 20, WALL, HALL_COLOR);
          R(room.x + room.w / 2 - 12, room.y - WALL, 2, WALL, '#f5b301');
          R(room.x + room.w / 2 + 10, room.y - WALL, 2, WALL, '#f5b301');
        }
      });
    }

    R(0, 0, lay.w, lay.h, WALL_COLOR);
    lay.rooms.forEach(function (room) {
      floor(room);
      backWall(room);
      wallDecor(room);
      floorDecor(room);
      room.seats.forEach(function (s) {
        var agent = agents[s.id];
        if (!agent) return;
        chair(s);
        deskAt(s.x, s.y, agent, hash(agent.id));
        if (opts.selected === s.id) bracket(s);
      });
    });
    doors();

    var people = [];
    var map = seatMap(lay);
    Object.keys(map).forEach(function (id) {
      var a = actors[id];
      var agent = agents[id];
      if (a && agent) people.push({ id: id, a: a, agent: agent });
    });
    people.sort(function (p, q) { return p.a.y - q.a.y; });
    people.forEach(function (p) {
      var pose = poseOf(p.a, p.agent);
      var step = pose === 'walk' ? walkStep : (frame % 8 < 4 ? 0 : 1);
      var bob = pose === 'stand' && !opts.reduceMotion && frame % 8 >= 4 ? 1 : 0;
      person(Math.round(p.a.x), Math.round(p.a.y) + bob, look(p.id), pose, step);
      if (pose === 'cheer' && !opts.reduceMotion) {
        for (var i = 0; i < 5; i += 1) {
          R(p.a.x - 4 + ((i * 7 + frame * 3) % 28), p.a.y - 2 - ((frame * 2 + i * 5) % 16), 2, 2, CONFETTI[i % 5]);
        }
      }
    });

    var seats = seatMap(lay);
    effects = effects.filter(function (fx) { return time - fx.t0 < 2300; });
    effects.forEach(function (fx) {
      var a = seats[fx.from];
      var b = seats[fx.to];
      if (!a || !b) return;
      var ax = a.seat.x + 34;
      var ay = a.seat.y + 14;
      var bx = b.seat.x + 34;
      var by = b.seat.y + 14;
      var t = (time - fx.t0) / 1800;
      var k;
      if (t < 1) {
        var e = t * t * (3 - 2 * t);
        var x = ax + (bx - ax) * e;
        var y = ay + (by - ay) * e - Math.sin(Math.PI * e) * 22;
        for (k = 1; k <= 4; k += 1) {
          var te = Math.max(0, e - k * 0.04);
          R(ax + (bx - ax) * te, ay + (by - ay) * te - Math.sin(Math.PI * te) * 22 + 2, 2, 2, 'rgba(255,255,255,' + (0.6 - k * 0.12).toFixed(2) + ')');
        }
        R(x - 6, y - 4, 12, 9, '#5a67a8');
        R(x - 5, y - 3, 10, 7, '#ffffff');
        for (k = 0; k < 5; k += 1) {
          R(x - 5 + k, y - 3 + k, 1, 1, '#5a67a8');
          R(x + 4 - k, y - 3 + k, 1, 1, '#5a67a8');
        }
        R(x - 1, y + 1, 2, 2, '#ff5c3a');
        return;
      }
      var burst = (t - 1) / 0.28;
      for (k = 0; k < 6; k += 1) {
        var ang = k / 6 * Math.PI * 2;
        R(bx + Math.cos(ang) * (4 + burst * 12), by + Math.sin(ang) * (4 + burst * 12), 2, 2, CONFETTI[k % 5]);
      }
    });

    if (day < 0.98) {
      R(0, 0, lay.w, lay.h, 'rgba(10,14,50,' + ((1 - day) * 0.42).toFixed(3) + ')');
      var glow = (1 - day);
      lay.rooms.forEach(function (room) {
        room.seats.forEach(function (s) {
          var agent = agents[s.id];
          if (!agent) return;
          R(s.x + 14, s.y + 18, 24, 24, 'rgba(255,226,122,' + (0.2 * glow).toFixed(3) + ')');
          if (agent.status === 'working') R(s.x + 26, s.y + 12, 36, 28, 'rgba(8,200,230,' + (0.16 * glow).toFixed(3) + ')');
        });
      });
    }
  }

  global.OfficeScene = {
    layout: layout,
    draw: draw,
    rectOf: rectOf,
    setCharacters: setCharacters,
    sendEnvelope: sendEnvelope,
    look: look,
    ROOM_W: ROOM_W,
    PALETTE: { skins: SKINS, hairs: HAIRS, styles: STYLES, tops: TOPS, bottoms: BOTTOMS }
  };
}(window));
