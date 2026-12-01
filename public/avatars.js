const mafiaKnightArm = [[48, 68], [45, 64, 51, 65, 54, 69, 53, 74, 50, 77, 50, 83, 49, 89, 40, 90, 38, 86, 38, 78, 40, 72, 43, 67]];
// Keep the saved avatar and purchase IDs when the artwork or name changes.
const avatarSheets = {
    black_mafia_knight: 'mafia_knight',
    chibi_witch: 'purple_witch',
    dragon: 'burgundy_dragon',
    ghost: 'sheet_ghost',
    princess: 'rose_princess',
    robot: 'amber_robot',
    soldier: 'field_soldier',
    panther: 'black_cat',
    husky: 'wolf',
    penguin: 'king_penguin',
    phoenix_knight: 'monkey'
};

// Idle artwork bounds, ground X and optional walking ground Y in the 128px frames.
const spriteBounds = {
    alien: [49, 21, 80, 109, 59.5, 111],
    amber_robot: [34, 12, 94, 89, 64],
    android: [49, 18, 79, 107, 65, 110],
    astronaut: [48, 21, 81, 110, 68.5],
    black_cat: [53, 28, 74, 89, 65.5],
    burgundy_dragon: [27, 13, 102, 89, 64.5],
    clown: [45, 17, 82, 108, 62.5],
    crystal_alien: [49, 19, 81, 110, 59.5],
    cyborg: [50, 8, 77, 89, 66.5],
    death: [34, 6, 91, 89, 68.5],
    doctor: [47, 9, 81, 89, 62.5],
    field_soldier: [47, 10, 80, 89, 63.5],
    hacker: [45, 20, 81, 110, 70.5, 112],
    king_penguin: [45, 19, 83, 89, 64],
    knight: [45, 25, 89, 122, 57.5],
    little_devil: [33, 9, 96, 89, 68.5],
    mafia_knight: [39, 13, 89, 107, 61.5],
    mafioso: [46, 7, 82, 89, 60.5],
    magic: [33, 13, 95, 121, 64.5, 124],
    monkey: [43, 16, 96, 89, 60.5],
    ninja: [45, 21, 97, 122, 58.5, 124],
    pepe: [41, 21, 87, 108, 65.5],
    purple_witch: [48, 7, 80, 89, 64.5],
    queen: [43, 20, 85, 116, 64, 120],
    rose_princess: [41, 10, 88, 89, 64.5],
    sheet_ghost: [36, 16, 91, 87, 64.5],
    shiba_inu: [48, 25, 79, 90, 61.5],
    wisp: [38, 17, 89, 85, 63.5],
    wolf: [48, 23, 81, 89, 64.5]
};

const characterSprites = {
    // Shoulder pivot and arm outline in the first 128px front-facing frame.
    characters: {
        mafia_knight: ['Noir Knight', ...mafiaKnightArm],
        black_mafia_knight: ['Black Noir Knight', ...mafiaKnightArm],
        alien: ['Alien', [55, 54], [49, 49, 57, 50, 57, 61, 54, 72, 58, 85, 50, 89, 46, 80, 47, 62]],
        android: ['Android', [55, 56], [48, 48, 59, 50, 58, 64, 55, 72, 58, 80, 52, 86, 47, 77, 47, 60]],
        astronaut: ['Astronaut', [54, 54], [48, 48, 58, 49, 57, 63, 55, 70, 56, 85, 49, 87, 46, 80, 47, 60]],
        chibi_witch: ['Witch', [55, 37], [54, 33, 58, 34, 58, 39, 56, 45, 55, 50, 56, 54, 55, 60, 52, 62, 50, 59, 50, 54, 51, 49, 51, 44, 52, 37]],
        death: ['Death'],
        cyborg: ['Cyborg', [55, 31], [53, 28, 58, 29, 59, 33, 57, 38, 56, 43, 55, 48, 55, 53, 52, 56, 49, 54, 49, 49, 50, 44, 51, 39, 51, 34]],
        dragon: ['Dragon'],
        ghost: ['Ghost'],
        hacker: ['Hacker', [55, 56], [48, 49, 59, 51, 58, 65, 56, 74, 58, 85, 50, 87, 47, 80, 47, 63]],
        knight: ['Knight', [54, 52], [47, 46, 57, 46, 58, 58, 54, 65, 57, 77, 51, 82, 45, 78, 44, 63]],
        wisp: ['Wisp'],
        magic: ['Wizard', [52, 55], [46, 50, 55, 51, 55, 63, 53, 70, 55, 83, 45, 87, 41, 80, 43, 68]],
        ninja: ['Ninja', [52, 54], [47, 49, 57, 48, 56, 62, 54, 70, 55, 84, 47, 88, 44, 82, 44, 65]],
        pepe: ['Pepe', [51, 57], [46, 53, 55, 55, 54, 60, 50, 64, 49, 75, 51, 84, 44, 87, 40, 80, 43, 66]],
        clown: ['Clown', [52, 57], [47, 54, 56, 54, 55, 62, 52, 68, 53, 79, 54, 84, 47, 84, 44, 79, 45, 66]],
        mafioso: ['Mafioso', [52, 33], [51, 28, 55, 31, 54, 38, 53, 45, 54, 53, 53, 61, 51, 65, 47, 63, 46, 57, 46, 49, 47, 41, 48, 33]],
        princess: ['Princess', [56, 36], [54, 32, 58, 33, 58, 39, 56, 43, 54, 49, 53, 56, 48, 59, 48, 54, 50, 48, 52, 40]],
        queen: ['Royal Queen', [54, 58], [49, 51, 58, 51, 58, 62, 55, 70, 57, 84, 51, 87, 47, 82, 48, 66]],
        robot: ['Robot', [44, 51], [42, 48, 48, 49, 51, 53, 49, 59, 47, 62, 47, 68, 43, 76, 36, 76, 33, 72, 34, 64, 39, 58, 39, 52]],
        soldier: ['Soldier', [53, 35], [50, 32, 56, 34, 55, 42, 55, 49, 54, 53, 53, 62, 49, 62, 48, 57, 48, 50, 49, 44, 49, 37]],
        doctor: ['Doctor', [52, 35], [52, 32, 55, 35, 54, 41, 53, 48, 54, 53, 53, 58, 52, 64, 48, 64, 47, 60, 47, 52, 48, 42, 49, 35]],
        panther: ['Black Cat'],
        husky: ['Wolf'],
        penguin: ['Penguin'],
        shiba_inu: ['Shiba Inu'],
        crystal_alien: ['Crystal Alien', [54, 58], [50, 52, 56, 52, 57, 66, 54, 78, 54, 88, 49, 87, 48, 76, 48, 64]],
        phoenix_knight: ['Monkey', [53, 48], [51, 44, 56, 46, 56, 52, 53, 60, 53, 68, 50, 75, 46, 76, 44, 73, 44, 66, 47, 54, 49, 47]],
        little_devil: ['Little Demon', [54, 56], [51, 54, 57, 55, 56, 59, 53, 64, 54, 69, 51, 74, 47, 74, 44, 70, 44, 67, 47, 61]]
    },
    legacy: {
        '🙂': 'mafioso', '😎': 'hacker', '😇': 'astronaut', '🤡': 'ninja',
        '👿': 'cyborg', '👾': 'dragon', '🐱': 'chibi_witch', '🐶': 'knight', '🐸': 'wisp',
        '👽': 'alien', '🤖': 'robot', '🐹': 'android', '💩': 'ghost',
        ca: 'crystal_alien', pk: 'phoenix_knight', devil: 'cyborg',
        pilot: 'mafioso', spartan: 'doctor', dead: 'death', lizard: 'wisp'
    },
    mirroredWalk: {ninja: {3: 5}},
    walkPreloads: new Map(),

    id(value) {
        if (typeof value !== 'string') return 'knight';
        if (Object.hasOwn(this.characters, value)) return value;
        return Object.hasOwn(this.legacy, value) ? this.legacy[value] : 'knight';
    },

    sheetFor(id) {
        return Object.hasOwn(avatarSheets, id) ? avatarSheets[id] : id;
    },

    markup(value, idle = false) {
        const id = this.id(value);
        const sheet = this.sheetFor(id);
        const [left, top, right, bottom, groundX, walkGroundY = bottom] = spriteBounds[sheet];
        const width = right - left;
        const height = bottom - top;
        const previewScale = Math.min(104 / height, 106 / width);
        const boardSize = Math.min(120 / height, 122 / width) * 100;
        const previewX = (64 - (left + right) / 2) * previewScale / 1.28;
        const previewY = (64 - (top + bottom) / 2) * previewScale / 1.28;
        return `<span class="character-sprite" data-character="${id}"${idle ? ' data-idle' : ''} aria-hidden="true"
            style="--idle-sheet:url(assets/${sheet}_idle.png);--preview-scale:${previewScale};--preview-x:${previewX}%;--preview-y:${previewY}%;
                --board-art-size:${boardSize}%;--ground-x:${groundX / 1.28}%;--idle-ground-y:${bottom / 1.28}%;--walk-ground-y:${walkGroundY / 1.28}%"></span>`;
    },

    profile() {
        return this.id(document.getElementById('avatarDisplay').dataset.avatar);
    },

    setProfile(value) {
        const button = document.getElementById('avatarDisplay');
        const id = this.id(value);
        button.dataset.avatar = id;
        button.innerHTML = this.markup(id, true);
    },

    preloadWalk(value) {
        const id = this.sheetFor(this.id(value));
        if (this.walkPreloads.has(id)) return;
        const image = new Image();
        image.src = `assets/${id}_walk.png`;
        this.walkPreloads.set(id, image);
    },

    walk(sprite, rows, columns) {
        const id = this.sheetFor(sprite.dataset.character);
        let row = [[3, 4, 5], [2, 0, 6], [1, 0, 7]][Math.sign(rows) + 1][Math.sign(columns) + 1];
        const mirroredRow = this.mirroredWalk[id]?.[row];
        if (mirroredRow !== undefined) row = mirroredRow;
        const sheetColumns = id === 'knight' ? 12 : 6;
        const frames = id === 'knight' && [1, 3, 4, 7].includes(row) ? 12 : 6;
        const image = this.walkPreloads.get(id);
        if (!image?.complete || !image.naturalWidth) return;
        sprite.style.setProperty('--walk-sheet', `url(assets/${id}_walk.png)`);
        sprite.style.setProperty('--walk-size', `${sheetColumns * 100}%`);
        sprite.style.setProperty('--walk-stop', `${frames * 100 / (sheetColumns - 1)}%`);
        sprite.style.setProperty('--walk-row', `${row * 100 / 7}%`);
        sprite.style.setProperty('--walk-frames', frames);
        sprite.style.setProperty('--walk-period', frames === 12 ? '1100ms' : '740ms');
        sprite.style.setProperty('--walk-facing', mirroredRow !== undefined ? '-1' : '1');
        sprite.dataset.motion = 'walk';
    },

    signal(sprite) {
        const [, shoulder, outline] = this.characters[sprite.dataset.character];
        sprite.dataset.motion = 'signal';
        if (!shoulder) return;
        const [shoulderX, shoulderY] = shoulder;
        const percent = coordinate => `${coordinate / 1.28}%`;
        const outlinePoints = [];
        for (let i = 0; i < outline.length; i += 2) {
            outlinePoints.push(`${percent(outline[i])} ${percent(outline[i + 1])}`);
        }
        const arm = outlinePoints.join(', ');
        sprite.style.setProperty('--arm-clip', `polygon(${arm})`);
        sprite.style.setProperty('--torso-clip', `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0,
            ${arm}, ${outlinePoints[0]}, 0 0)`);
        sprite.style.setProperty('--arm-pivot', `${percent(shoulderX)} ${percent(shoulderY)}`);
        sprite.style.setProperty('--arm-angle', shoulderX < 64 ? '145deg' : '-145deg');
        sprite.dataset.armSignal = '';
    }
};

if (typeof module !== 'undefined') module.exports = characterSprites;
