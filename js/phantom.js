/**
 * 🎯 PHANTOM CHESS - VERSION AVEC FILE D'ATTENTE ET BLOCAGE UI
 *
 * Nouvelles fonctionnalités :
 * - File d'attente des coups (moveQueue)
 * - Blocage de l'UI pendant l'exécution des mouvements
 * - Écoute du BLE_MOVE_DONE pour synchroniser
 */

class PhantomChessboard {
    constructor() {
        // UUIDs Bluetooth
        this.SERVICE_UUID = 'fd31a840-22e7-11eb-adc1-0242ac120002';
        this.UUID_GAME = 'cc68a66e-3bfa-4614-a77f-f46954a4c103';
        this.UUID_MECHANISM_SPEED = 'acb646cc-92ca-11ee-b9d1-0242ac120002';
        this.UUID_SOUND_SETTINGS = 'acb64a32-92ca-11ee-b9d1-0242ac120002';
        this.UUID_BATTERY = '7b204548-40c4-11eb-adc1-0242ac120002';
        this.UUID_SETSTATE = 'acb6543c-92ca-11ee-b9d1-0242ac120002';
        this.UUID_JUMP_TO_CENTER = '5e316147-4550-4cf3-8e2b-edc098312a43';
        this.UUID_VERSION = '392d9e66-937a-11ee-b9d1-0242ac120002';
        this.UUID_FACTORY_RESET = 'b583ff00-b77a-42f5-a53f-a9bf4c291d80';

        // OpCodes
        this.OP_CODES = {
            GAME_START: 0,
            GAME_END: 1,
            MOVEMENT: 2,
            MOVEMENT_VERIFY: 3,
            VOICE_COMMAND: 4,
            TAKE_BACK: 5,
            BOARD_STATE: 6,
            CALIBRATION: 7,
            ERROR_MSG: 8,
            CHECK_SOUND: 9,
            SIDE: 10,
            GAME_ASSISTANCE: 11,
            BLE_MOVE_DONE: 12,
            SNAPTOCENTERCOM: 13,
            RESET_DETECTION: 14
        };

        this.OP_CODE_NAMES = {
            0: 'GAME_START', 1: 'GAME_END', 2: 'MOVEMENT', 3: 'MOVEMENT_VERIFY',
            4: 'VOICE_COMMAND', 5: 'TAKE_BACK', 6: 'BOARD_STATE', 7: 'CALIBRATION',
            8: 'ERROR_MSG', 9: 'CHECK_SOUND', 10: 'SIDE', 11: 'GAME_ASSISTANCE',
            12: 'BLE_MOVE_DONE', 13: 'SNAPTOCENTERCOM', 14: 'RESET_DETECTION'
        };

        // État
        this.device = null;
        this.server = null;
        this.service = null;
        this.characteristics = {};
        this.isConnected = false;
        this.enabled = false;
        this.lastFenSent = null;
        this.gameInitialized = false;

        // 🆕 File d'attente et état de mouvement
        this.moveQueue = [];
        this.isMoving = false;
        this.moveDoneResolver = null;
        this.moveTimeout = null;
        this.MOVE_TIMEOUT_MS = 30000; // 30 secondes max par mouvement
        // Coups joués depuis la dernière calibration (historique des erreurs)
        this.movesSinceCal = 0;
        // Calibration avant la mise en place d'une nouvelle partie, toutes les N parties (0 : jamais), cf. dueCalibration.
        // La calibration ne déplace le chariot que sur les cases de départ : elle n'a de sens qu'à l'initialisation.
        this.autoRecalEvery = 3;
        this.gamesSinceCal = 0;
        try {
            const v = localStorage.getItem('phantomAutoRecalGames');
            if (v !== null) this.autoRecalEvery = Number(v) || 0;
            this.gamesSinceCal = Number(localStorage.getItem('phantomGamesSinceCal')) || 0;
        } catch (e) { }
        // Dames de rechange posées au cimetière : blanche en a0, noire en a9 (localStorage phantomSpareQueens = '0' : aucune)
        this.spareQueens = true;
        try { this.spareQueens = localStorage.getItem('phantomSpareQueens') !== '0'; } catch (e) { }
        this.savedTimerState = null; // Pour la pause du timer de vote

        // 🆕 Webcam
        this.webcamStream = null;
        this.webcamOpacity = 0.5;

        console.log('🎯 PhantomChessboard initialisé (avec file d\'attente)');
    }

    // ========== GESTION DE L'OVERLAY UI ==========


    /**
     * 🆕 Met en pause le timer de vote (compatible avec chessVoterApp.js)
     */
    pauseVoteTimer() {
        // Vérifier si intervalId existe (variable globale de chessVoterApp.js)
        if (typeof intervalId !== 'undefined' && intervalId !== null) {
            this.savedTimerState = {
                intervalId: intervalId,
                voterTimer: typeof voterTimer !== 'undefined' ? voterTimer : 0,
                wasActive: true
            };
            clearInterval(intervalId);
            intervalId = null;
            this.log(`⏸️ Timer en pause (${this.savedTimerState.voterTimer}s restantes)`, 'info');
        } else {
            // Pas de timer actif, on note qu'il ne faudra pas en relancer un
            this.savedTimerState = { wasActive: false };
            this.log('⏸️ Pas de timer actif à mettre en pause', 'info');
        }
    }

    /**
     * 🆕 Reprend le timer de vote (seulement s'il était actif avant)
     */
    resumeVoteTimer() {
        // Ne reprendre que si le timer était actif avant la pause
        if (this.savedTimerState && this.savedTimerState.wasActive && this.savedTimerState.voterTimer > 0) {
            // Restaurer voterTimer
            if (typeof voterTimer !== 'undefined') {
                voterTimer = this.savedTimerState.voterTimer;
            }

            // Relancer l'interval
            if (typeof bip === 'function') {
                intervalId = setInterval(function() {
                    bip(true);
                }, 1000);
                this.log(`▶️ Timer repris: ${this.savedTimerState.voterTimer}s restantes`, 'info');
            }
        }
        this.savedTimerState = null;
    }

    /**
     * 🆕 Synchronise la position actuelle au Phantom (appelé à la connexion)
     */
    syncCurrentPosition() {
        // La page affichée (Tournoi, Live) peut suivre sa propre partie : c'est elle qui fait foi
        const route = ((location.hash.startsWith('#/') ? location.hash : '#' + appPath() + location.search).split('/')[1] || '').split('?')[0];
        const provided = window.phantomPositionProviders?.[route]?.();
        if (typeof provided === 'function') {
            // La page gère elle-même la mise en place (ex. Tournoi : choix position actuelle / rejouer)
            provided();
            return;
        }
        if (provided) {
            this.log('📋 Partie suivie détectée, synchronisation...', 'info');
            const mode = route === '24h' ? 'h24' : route;
            window.PhantomOwner?.claim(mode);
            if (window.PhantomOwner) window.PhantomOwner.src = mode;
            this.syncPosition(provided);
            return;
        }
        if (typeof chess === 'undefined') {
            this.log('⚠️ Pas de partie en cours', 'info');
            return;
        }

        const currentFen = chess.fen();
        const initialFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

        // Vérifier si on est à la position initiale
        if (currentFen.startsWith(initialFen)) {
            this.log('📋 Position initiale, synchronisation légère', 'info');
        } else {
            this.log('📋 Partie en cours détectée, synchronisation...', 'info');
        }

        // Lancer la synchronisation (le timer sera mis en pause automatiquement par showBlockingOverlay)
        this.syncPosition(currentFen);
    }

    // ========== GESTION DE LA FILE D'ATTENTE ==========

    /**
     * Ajoute un FEN à la file d'attente et lance le traitement
     */
    queuePosition(fen) {
        // Recalibration en cours : on garde la dernière position pour après
        if (this.recalibrating) {
            this.pendingFen = fen;
            return;
        }
        // 🆕 Détecter si c'est un reset vers la position initiale
        const initialFenStart = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
        const fenPosition = fen.split(' ')[0];

        if (fenPosition === initialFenStart && this.lastFenSent !== null) {
            this.log('🔄 Détection reset partie - réinitialisation', 'info');
            this.lastFenSent = null; // Permettre le nouveau GAME_START
            this.moveQueue = []; // Vider la file en cours
        }

        // Éviter les doublons consécutifs
        const lastInQueue = this.moveQueue[this.moveQueue.length - 1];
        if (lastInQueue === fen || (this.moveQueue.length === 0 && this.lastFenSent === fen)) {
            console.log('⏭️ FEN identique, ignoré');
            return;
        }

        this.moveQueue.push(fen);
        this.log(`📥 FEN ajouté à la file (${this.moveQueue.length} en attente)`, 'info');

        // Lancer le traitement si pas déjà en cours
        if (!this.isMoving) {
            this.processQueue();
        } else {
            // Mettre à jour l'overlay avec le nombre en attente
            this.showBlockingOverlay?.(window.tt('ui.phantom.moving'), this.moveQueue.length);
        }
    }

    /**
     * Traite la file d'attente coup par coup
     */
    async processQueue() {
        if (this.isMoving || this.moveQueue.length === 0) {
            return;
        }

        this.isMoving = true;
        const fen = this.moveQueue.shift();
        const remaining = this.moveQueue.length;

        // Émettre l'événement pour mettre le timer en pause (seulement au premier coup)
        window.dispatchEvent(new CustomEvent('phantomMoveStart'));

        this.log(`🎯 Traitement du coup (${remaining} restants)`, 'info');

        const isMove = this.lastFenSent !== null;   // sinon mise en place complète (GAME_START)
        const newGame = !isMove && fen.split(' ')[0] === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
        // Nouvelle partie et calibration due : calibration d'abord, puis mise en place de la dernière position demandée
        if (newGame && this.dueCalibration()) {
            const target = this.moveQueue.length ? this.moveQueue[this.moveQueue.length - 1] : fen;
            this.log(`🛠️ Calibration avant la nouvelle partie (${this.gamesSinceCal} parties depuis la dernière)`, 'info');
            this.isMoving = false;
            this.recalibrate(() => target);
            return;
        }

        try {
            // Exécuter le mouvement et attendre BLE_MOVE_DONE
            const r = await this.syncPositionAndWait(fen);
            if (isMove) this.movesSinceCal++;
            if (newGame) this.setGamesSinceCal(this.gamesSinceCal + 1);
            if (r === 'timeout') this.log("⏭️ Pas de confirmation de l'échiquier : on passe à la suite", 'warn');
            else this.log('✅ Mouvement terminé', 'success');
        } catch (error) {
            this.log(`❌ Erreur mouvement: ${error.message}`, 'error');
        }

        // Petit délai entre les mouvements pour laisser le board se stabiliser
        await new Promise(resolve => setTimeout(resolve, 300));

        // Recalibration lancée pendant ce coup : elle reprend la main
        if (this.recalibrating) {
            this.isMoving = false;
            return;
        }

        // Si la queue est vide, le Phantom a terminé tous ses mouvements
        if (this.moveQueue.length === 0) {
            this.isMoving = false;
            // Émettre l'événement APRÈS que BLE_MOVE_DONE a été reçu
            window.dispatchEvent(new CustomEvent('phantomMoveComplete'));
            return;
        }

        // Traiter le prochain coup (sans réémettre phantomMoveStart)
        this.isMoving = false;
        this.processQueue();
    }

    /**
     * Synchronise la position ET attend le BLE_MOVE_DONE
     */
    async syncPositionAndWait(fen) {
        return new Promise(async (resolve, reject) => {
            // Créer une promesse qui sera résolue par handleGameNotification
            this.moveDoneResolver = resolve;

            // Délai de sécurité, compté depuis le dernier signal de l'échiquier (relancé par bumpMoveTimeout) :
            // une mise en place complète (nouvelle partie, rangement, après réparation) peut durer plusieurs minutes
            const timeoutMs = this.lastFenSent === null ? 360000 : this.MOVE_TIMEOUT_MS;
            this.moveTimeoutMs = timeoutMs;
            this.moveTimeoutFire = () => {
                this.log(`⚠️ Timeout mouvement (${timeoutMs / 1000}s sans nouvelles de l'échiquier)`, 'warn');
                this.moveTimeout = null;
                this.moveDoneResolver = null;
                resolve('timeout'); // On continue quand même
            };
            this.moveTimeout = setTimeout(this.moveTimeoutFire, timeoutMs);

            try {
                // Convertir FEN en matrice 10x10
                const matrix = this.fenToMatrix(fen);

                // Debug: afficher la matrice
                console.log('📋 Matrice générée:\n' + this.formatMatrix(matrix));

                // Déterminer la couleur qui joue (inversée pour le Phantom)
                const fenParts = fen.split(' ');
                const colorToPlay = (fenParts.length > 1 && fenParts[1] === 'b') ? 'W' : 'B';

                // Envoyer via GAME_START avec la matrice
                await this.sendCommand(this.OP_CODES.GAME_START, matrix + ',' + colorToPlay);

                // Attendre un peu puis envoyer SIDE
                await new Promise(r => setTimeout(r, 300));
                await this.sendCommand(this.OP_CODES.SIDE, '2');

                this.lastFenSent = fen;

                // Note: La promesse sera résolue par handleGameNotification quand BLE_MOVE_DONE arrive
                // ou par le timeout si ça prend trop longtemps

            } catch (error) {
                clearTimeout(this.moveTimeout);
                this.moveDoneResolver = null;
                reject(error);
            }
        });
    }

    /** L'échiquier a donné signe de vie pendant un mouvement : le délai de sécurité repart de zéro */
    bumpMoveTimeout() {
        if (!this.moveTimeout || !this.moveDoneResolver || !this.moveTimeoutFire) return;
        clearTimeout(this.moveTimeout);
        this.moveTimeout = setTimeout(this.moveTimeoutFire, this.moveTimeoutMs);
    }

    // ========== CONVERSION FEN → MATRICE 10x10 ==========

    fenToMatrix(fen) {
        const position = fen.split(' ')[0];
        const rows = position.split('/');

        const board = [];
        for (const row of rows) {
            let boardRow = '';
            for (const char of row) {
                if (/\d/.test(char)) {
                    boardRow += '.'.repeat(parseInt(char));
                } else {
                    boardRow += char;
                }
            }
            board.push(boardRow.padEnd(8, '.'));
        }

        // Rotation 90° horaire pour le Phantom
        // Chaque colonne du FEN devient une ligne de la matrice
        // L'ordre dans chaque ligne va du rang 8 au rang 1
        const rotated = [];
        for (let col = 0; col < 8; col++) {
            let newRow = '';
            for (let row = 0; row < 8; row++) {  // De 0 à 7 (rang 8 à rang 1)
                newRow += board[row][col];
            }
            rotated.push(newRow);
        }

        // Construire la matrice 10x10
        let matrix = '..........'; // Première ligne (cimetière)
        for (const row of rotated) {
            matrix += '.' + row + '.';
        }
        matrix += '..........'; // Dernière ligne (cimetière)

        return this.withSpareQueens(matrix, position);
    }

    /**
     * Dames de rechange : la blanche en a0 (index 19), la noire en a9 (index 10), annoncées au Phantom
     * tant que la couleur n'a pas deux dames sur l'échiquier. Une promotion en deuxième dame retire la
     * dame de rechange de la position voulue : le Phantom va la chercher au cimetière pour la poser.
     * Une dame prise ensuite (une seule de nouveau) : le Phantom ramène une dame en a0 / a9.
     */
    withSpareQueens(matrix, position) {
        if (!this.spareQueens) return matrix;
        const count = (c) => position.split(c).length - 1;
        const m = matrix.split('');
        if (count('Q') < 2) m[19] = 'Q';
        if (count('q') < 2) m[10] = 'q';
        return m.join('');
    }

    formatMatrix(matrix) {
        let result = '  0 1 2 3 4 5 6 7 8 9\n';
        for (let i = 0; i < 10; i++) {
            result += `${i} ${matrix.slice(i * 10, (i + 1) * 10).split('').join(' ')}\n`;
        }
        return result;
    }

    // ========== CONNEXION BLUETOOTH ==========

    async connect() {
        try {
            this.log('🔍 Recherche Phantom...', 'info');

            this.device = await navigator.bluetooth.requestDevice({
                filters: [{ namePrefix: 'Phantom' }],
                optionalServices: [this.SERVICE_UUID]
            });

            this.log(`📱 Appareil: ${this.device.name}`, 'info');

            this.device.addEventListener('gattserverdisconnected', () => {
                this.log('🔌 Déconnecté', 'warn');
                this.isConnected = false;
                this.moveQueue = [];
                this.isMoving = false;
                this.updateUI(false);
            });

            return await this.connectGatt();
        } catch (error) {
            this.log(`❌ Erreur: ${error.message}`, 'error');
            return false;
        }
    }

    /**
     * Connexion GATT à l'appareil déjà choisi. Sert aussi à se reconnecter sans
     * fenêtre de choix quand le Phantom redémarre (réparation du centrage).
     */
    async connectGatt({ quiet = false, afterRepair = false } = {}) {
        try {
            this.server = await this.device.gatt.connect();
            this.service = await this.server.getPrimaryService(this.SERVICE_UUID);

            // Caractéristique de jeu
            this.characteristics.game = await this.service.getCharacteristic(this.UUID_GAME);
            await this.characteristics.game.startNotifications();
            this._onGame ??= (e) => this.handleGameNotification(e);
            this.characteristics.game.addEventListener('characteristicvaluechanged', this._onGame);

            // Caractéristiques optionnelles
            try {
                this.characteristics.speed = await this.service.getCharacteristic(this.UUID_MECHANISM_SPEED);
                // Lire la vitesse actuelle
                const speedValue = await this.characteristics.speed.readValue();
                const currentSpeed = parseInt(new TextDecoder().decode(speedValue));
                this.currentSpeed = currentSpeed;
                this.log(`⚡ Vitesse actuelle: ${currentSpeed}/5`, 'info');

                refreshPhantomSpeedControls();
            } catch (e) {
                this.log('⚠️ Vitesse non disponible', 'warn');
            }

            try {
                this.characteristics.sound = await this.service.getCharacteristic(this.UUID_SOUND_SETTINGS);
            } catch (e) { }

            try {
                this.characteristics.battery = await this.service.getCharacteristic(this.UUID_BATTERY);
                const batteryValue = await this.characteristics.battery.readValue();
                const batteryStr = new TextDecoder().decode(batteryValue);
                this.log(`🔋 Batterie: ${batteryStr}%`, 'info');
            } catch (e) { }

            // Diagnostic : version, réglage « jump to center » et état de l'échiquier
            const readText = async (uuid, key) => {
                const c = await this.service.getCharacteristic(uuid);
                this.characteristics[key] = c;
                return new TextDecoder().decode(await c.readValue());
            };
            try { this.version = await readText(this.UUID_VERSION, 'version'); this.log(`ℹ️ Version: ${this.version}`, 'info'); } catch (e) { }
            try { this.jumpToCenter = await readText(this.UUID_JUMP_TO_CENTER, 'jump'); this.log(`ℹ️ Jump to center: ${this.jumpToCenter}`, 'info'); } catch (e) { }
            try {
                this.boardState = await readText(this.UUID_SETSTATE, 'state');
                this.log(`📊 État: ${this.boardState}`, 'info');
                this.watchWaitingSide(this.boardState);
                await this.characteristics.state.startNotifications();
                this._onState ??= (e) => {
                    const state = new TextDecoder().decode(e.target.value);
                    if (state === this.boardState) return;
                    this.boardState = state;
                    this.bumpMoveTimeout();
                    this.log(`📊 État: ${state}`, 'received');
                    this.watchWaitingSide(state);
                    this.watchMismatchLoop(state);
                };
                this.characteristics.state.addEventListener('characteristicvaluechanged', this._onState);
            } catch (e) { }

            this.isConnected = true;
            this.enabled = true;
            this.log('✅ Connecté!', 'success');
            this.updateUI(true);

            // 🆕 Sauvegarder l'état en localStorage
            this.saveState();

            // 🆕 Webcam et position en cours (la réparation repose elle-même la position)
            if (!afterRepair) {
                if (phantomWebcamWanted()) this.startWebcam(); // option du menu Phantom, désactivée par défaut
                this.syncCurrentPosition();
            }

            return true;
        } catch (error) {
            if (!quiet) this.log(`❌ Erreur: ${error.message}`, 'error');
            return false;
        }
    }

    async disconnect() {
        if (this.device && this.device.gatt.connected) {
            this.device.gatt.disconnect();
        }
        this.isConnected = false;
        this.moveQueue = [];
        this.isMoving = false;

        // 🆕 Effacer l'état sauvegardé
        this.clearState();

        // 🆕 Arrêter la webcam
        this.stopWebcam();

        this.updateUI(false);
    }

    // ========== NOTIFICATIONS ==========

    handleGameNotification(event) {
        const value = event.target.value;
        const decoder = new TextDecoder('utf-8');
        const bytes = new Uint8Array(value.buffer);

        try {
            const strValue = decoder.decode(value);
            const opCode = bytes[0];
            const opName = this.OP_CODE_NAMES[opCode] || `0x${opCode.toString(16)}`;
            const dataStr = strValue.substring(1);
            if (opCode !== this.OP_CODES.BLE_MOVE_DONE) this.bumpMoveTimeout();

            // Erreur de l'échiquier : texte complet (une fois par message, puis un compteur)
            if (opCode === this.OP_CODES.ERROR_MSG) {
                // Message répété : on ne relogue pas, mais la fenêtre est quand même (ré)affichée
                const repeat = dataStr === this.lastError;
                if (repeat) {
                    this.lastErrorCount = (this.lastErrorCount || 1) + 1;
                    if (this.lastErrorCount % 20 === 0) this.log(`⚠️ ERROR_MSG identique ×${this.lastErrorCount}`, 'warn');
                } else {
                    this.lastError = dataStr;
                    this.lastErrorCount = 1;
                }
                const d = this.describeSensorError(dataStr);
                if (d && !dataStr.startsWith('CLEAN')) this.lastSensorDetail = d;
                if (dataStr.startsWith('CLEAN')) {   // « CLEAN: Match. » : capteurs conformes
                    if (!repeat) this.log(d ? `🧲 Capteurs OK : ${d.seen}/${d.total} pièces détectées` : '🧲 Capteurs OK', 'success');
                    window.dispatchEvent(new CustomEvent('phantomSensorsOk'));
                    return;
                }
                if (!repeat) {
                    this.recordError(dataStr, d);
                    this.log(`⚠️ [ERROR_MSG] ${dataStr}`, 'warn');
                    if (d) this.log(`🧲 Capteurs : ${d.seen}/${d.total} pièces détectées` +
                        (d.extra.length ? `, détection sur cases vides : ${d.extra.join(' ')}` : '') +
                        (d.missing.length && d.missing.length <= 12 ? `, manquantes : ${d.missing.join(' ')}` : ''), 'warn');
                }
                // Écart capteurs / position attendue : fenêtre avec la position ; autre erreur : fenêtre avec le message brut
                if (d) window.dispatchEvent(new CustomEvent('phantomSensorMismatch', { detail: d }));
                else window.dispatchEvent(new CustomEvent('phantomError', { detail: dataStr }));
                return;
            }

            // Log
            if (dataStr.trim() && dataStr.length < 100) {
                this.log(`📥 [${opName}] "${dataStr}"`, 'received');
            } else if (dataStr.trim()) {
                this.log(`📥 [${opName}] (${dataStr.length} chars)`, 'received');
            } else {
                this.log(`📥 [${opName}]`, 'received');
            }

            if (this.calibrationResolver && (opCode === this.OP_CODES.CALIBRATION || opCode === this.OP_CODES.BLE_MOVE_DONE)) {
                const done = this.calibrationResolver;
                this.calibrationResolver = null;
                done();
            }

            // 🆕 BLE_MOVE_DONE - Résoudre la promesse en attente
            if (opCode === this.OP_CODES.BLE_MOVE_DONE) {
                this.log(`🎯 MOVE_DONE reçu!`, 'success');

                if (this.moveTimeout) {
                    clearTimeout(this.moveTimeout);
                    this.moveTimeout = null;
                }

                if (this.moveDoneResolver) {
                    const resolver = this.moveDoneResolver;
                    this.moveDoneResolver = null;
                    resolver();
                }
            }

            // MOVEMENT_VERIFY - répondre automatiquement
            if (opCode === this.OP_CODES.MOVEMENT_VERIFY) {
                this.log(`✅ Auto-validation du mouvement`, 'info');
                this.sendCommand(this.OP_CODES.MOVEMENT_VERIFY, '1');
            }

        } catch (error) {
            console.error('Erreur notification:', error);
        }
    }

    // ========== ENVOI DE COMMANDES ==========

    async sendCommand(opCode, data = '') {
        if (!this.characteristics.game) {
            this.log('⚠️ Non connecté', 'warn');
            return false;
        }

        try {
            const message = String.fromCharCode(opCode) + data;
            const encoded = new TextEncoder().encode(message);
            await this.characteristics.game.writeValue(encoded);

            const opName = this.OP_CODE_NAMES[opCode] || `0x${opCode.toString(16)}`;
            if (data.length < 50) {
                this.log(`📤 [${opName}] "${data}"`, 'sent');
            } else {
                this.log(`📤 [${opName}] (${data.length} chars)`, 'sent');
            }
            return true;
        } catch (error) {
            this.log(`❌ Erreur envoi: ${error.message}`, 'error');
            return false;
        }
    }

    // ========== COMMANDES DE JEU ==========

    async sendGameStart() {
        const initialFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
        const matrix = this.fenToMatrix(initialFen);
        return await this.sendCommand(this.OP_CODES.GAME_START, matrix + ',W');
    }

    async sendGameEnd() {
        this.gameInitialized = false;
        this.moveQueue = [];
        this.isMoving = false;
        this.lastFenSent = null; // 🆕 Réinitialiser pour permettre un nouveau GAME_START propre
        return await this.sendCommand(this.OP_CODES.GAME_END);
    }

    async calibrate() {
        return await this.sendCommand(this.OP_CODES.CALIBRATION);
    }

    /**
     * L'échiquier reste parfois bloqué en « Waiting Side » après la mise en place des pièces
     * (le côté envoyé juste après GAME_START n'a pas été pris en compte) : on le renvoie.
     */
    watchWaitingSide(state) {
        clearTimeout(this._sideTimer);
        const waiting = (s) => /waiting\s*side/i.test(s || '');
        if (!waiting(state)) { this._sideRetries = 0; return; }
        const max = 3;
        if ((this._sideRetries || 0) >= max) {
            this.log('⚠️ Le Phantom attend toujours le côté : essaie « Synchroniser »', 'warn');
            return;
        }
        this._sideTimer = setTimeout(async () => {
            if (!this.isConnected || this.repairing || !waiting(this.boardState)) return;
            this._sideRetries = (this._sideRetries || 0) + 1;
            this.log(`↻ Phantom en attente du côté : renvoi (${this._sideRetries}/${max})`, 'warn');
            try { await this.sendCommand(this.OP_CODES.SIDE, '2'); } catch (e) { }
            this.watchWaitingSide(this.boardState);
        }, this.sideRetryMs ?? 3000);
    }

    /**
     * L'échiquier peut boucler « Setting Up » ↔ « Managing Mismatch » (il bippe) sans envoyer
     * d'ERROR_MSG avec les relevés des capteurs : au 3e « Managing Mismatch » en 30 s, on affiche
     * quand même la position attendue (avec les cases du dernier relevé s'il porte sur cette position).
     * La boucle finie (autre état), la fenêtre se referme.
     */
    watchMismatchLoop(state) {
        const mismatch = /mismatch/i.test(state || '');
        const settingUp = /setting\s*up/i.test(state || '');
        if (!mismatch && !settingUp) {
            this._mismatchTimes = [];
            if (this._mismatchLoop) {
                this._mismatchLoop = false;
                window.dispatchEvent(new CustomEvent('phantomSensorsOk'));
            }
            return;
        }
        if (!mismatch) return;
        const now = Date.now();
        this._mismatchTimes = (this._mismatchTimes || []).filter(t => now - t < 30000).concat(now);
        if (this._mismatchTimes.length < 3 || !this.lastFenSent) return;
        const expected = this.fenToMatrix(this.lastFenSent);
        const last = this.lastSensorDetail?.expected === expected ? this.lastSensorDetail : null;
        if (!this._mismatchLoop) {
            this._mismatchLoop = true;
            this.log('⚠️ Phantom bloqué sur un écart de position (sans relevé des capteurs)' +
                (last ? ` ; dernier relevé : manquantes ${last.missing.join(' ') || '-'}, en trop ${last.extra.join(' ') || '-'}` : ''), 'warn');
            this.recordError('mismatch loop', last);
        }
        window.dispatchEvent(new CustomEvent('phantomSensorMismatch', {
            detail: last || { expected, missing: [], extra: [], seen: null, total: null, unlocated: true }
        }));
    }

    /**
     * Réglages d'usine : l'échiquier redémarre (il faut ensuite le reconnecter).
     * Remet aussi à zéro les réglages de la mécanique enregistrés dans le Phantom.
     */
    async factoryReset() {
        const c = await this.service.getCharacteristic(this.UUID_FACTORY_RESET);
        await c.writeValue(new TextEncoder().encode('1'));
        this.log('♻️ Réinitialisation usine envoyée, le Phantom redémarre', 'warn');
        setTimeout(() => this.disconnect(), 1000);
        return true;
    }

    /** Confirmation commune à tous les boutons « Réparer le centrage » */
    confirmRepair() {
        return window.confirm(window.tt('ui.phantom.repairConfirm'));
    }

    /**
     * Répare un décalage de la mécanique (pièces posées à côté des cases) :
     * réinitialisation usine (recentre le chariot), reconnexion automatique,
     * vitesse restaurée, puis la position est reposée par un GAME_START complet.
     * Après le redémarrage le Phantom lance tout seul une partie de démonstration :
     * GAME_END ne l'arrête pas, seul le GAME_START de la position la remplace.
     * @param {() => string|null} getFen position à reposer (null : position initiale)
     */
    async repairCentering(getFen = () => null) {
        if (!this.isConnected || this.repairing || this.recalibrating) return false;
        const device = this.device;
        const speed = this.currentSpeed;
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        this.repairing = true;
        this.recalibrating = true;   // positions reçues pendant la réparation : gardées pour après
        this.pendingFen = null;
        this.movesSinceCal = 0;
        this.setGamesSinceCal(0);
        this.lastError = null;
        window.dispatchEvent(new CustomEvent('phantomMoveStart'));
        this.showBlockingOverlay?.(window.tt('ui.phantom.repairing'), 0);
        let ok = false;
        try {
            this.moveQueue = [];
            if (this.moveTimeout) { clearTimeout(this.moveTimeout); this.moveTimeout = null; }
            const pending = this.moveDoneResolver;
            this.moveDoneResolver = null;
            pending?.();

            this.log('🛠️ Réparation du centrage : réinitialisation usine, le Phantom redémarre', 'warn');
            const gone = new Promise(r => {
                device.addEventListener('gattserverdisconnected', r, { once: true });
                setTimeout(r, 8000);
            });
            const c = await this.service.getCharacteristic(this.UUID_FACTORY_RESET);
            await c.writeValue(new TextEncoder().encode('1'));
            await gone;
            if (device.gatt.connected) device.gatt.disconnect();

            // Reconnexion au même appareil, sans fenêtre de choix
            this.log('🔄 Attente du redémarrage...', 'info');
            for (let i = 0; i < 25 && !ok; i++) {
                await sleep(this.repairRetryMs ?? 2000);
                ok = await this.connectGatt({ quiet: true, afterRepair: true });
            }
            if (!ok) {
                this.log('❌ Le Phantom ne s\'est pas reconnecté : reconnecte-le à la main', 'error');
                return false;
            }
            if (speed && speed !== this.currentSpeed) {
                await this.setSpeed(speed);
                this.currentSpeed = speed;
            }
            await this.sendGameEnd();
            await sleep(1000);
        } catch (error) {
            this.log(`❌ Réparation : ${error.message}`, 'error');
            ok = false;
            return false;
        } finally {
            this.repairing = false;
            this.recalibrating = false;
            this.isMoving = false;
            if (!ok) {
                this.hideBlockingOverlay?.();
                window.dispatchEvent(new CustomEvent('phantomMoveComplete'));
            }
        }
        const target = this.pendingFen || getFen();
        this.pendingFen = null;
        this.lastFenSent = null;
        if (typeof target === 'function') {   // la page propose elle-même la mise en place (Tournoi)
            this.hideBlockingOverlay?.();
            window.dispatchEvent(new CustomEvent('phantomMoveComplete'));
            target();
            return true;
        }
        const fen = target || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
        this.log('♟️ Remise en place des pièces', 'info');
        this.queuePosition(fen);
        return true;
    }

    /**
     * Lit « ERROR: Chessboard and sensor matrix do not match.,<attendu>,<capteurs> ».
     * Matrices 10×10 colonne par colonne (bordure comprise) : colonne 1..8 = a..h,
     * ligne 1..8 = rangée 8..1. Capteurs : '0' = pièce détectée (actif bas).
     */
    describeSensorError(text) {
        const parts = String(text).split(',');
        const expected = parts.find(p => p.length === 100 && /[a-zA-Z.]/.test(p) && !/^[01]+$/.test(p));
        const sensors = parts.find(p => p.length === 100 && /^[01]+$/.test(p));
        if (!expected || !sensors) return null;
        const square = i => 'abcdefgh'[Math.floor(i / 10) - 1] + (9 - (i % 10));
        const inside = i => i % 10 >= 1 && i % 10 <= 8 && i >= 10 && i < 90;
        const missing = [], extra = [];
        let seen = 0, total = 0;
        for (let i = 0; i < 100; i++) {
            if (!inside(i)) continue;
            const piece = expected[i] !== '.';
            const detected = sensors[i] === '0';
            if (piece) total++;
            if (piece && detected) seen++;
            if (piece && !detected) missing.push(square(i));
            if (!piece && detected) extra.push(square(i));
        }
        return { seen, total, missing, extra, expected, sensors };
    }

    /**
     * Garde les dernières erreurs de l'échiquier (localStorage « phantomErrorLog ») avec le
     * nombre de coups joués depuis la dernière calibration : pour voir après coup ce qui s'est
     * passé et si les erreurs suivent une dérive de la mécanique. Console : phantomChessboard.errorLog()
     */
    recordError(text, d) {
        try {
            const log = JSON.parse(localStorage.getItem('phantomErrorLog') || '[]');
            log.push({
                at: new Date().toISOString(),
                route: (location.pathname + location.hash).slice(0, 40),
                moves: this.movesSinceCal,
                msg: d ? `capteurs ${d.seen}/${d.total}` + (d.missing.length ? ` manquantes ${d.missing.join(' ')}` : '') +
                    (d.extra.length ? ` en trop ${d.extra.join(' ')}` : '') : String(text).slice(0, 300)
            });
            localStorage.setItem('phantomErrorLog', JSON.stringify(log.slice(-40)));
        } catch (e) { }
    }

    errorLog() {
        try { return JSON.parse(localStorage.getItem('phantomErrorLog') || '[]'); } catch (e) { return []; }
    }

    /**
     * Calibration automatique : la mécanique (moteurs pas à pas, sans retour de position) peut perdre
     * quelques pas et se décaler peu à peu. La calibration ne passe que par les cases de départ :
     * on la fait avant de mettre en place une nouvelle partie, toutes les `autoRecalEvery` parties. 0 : jamais.
     */
    dueCalibration() {
        return !!this.autoRecalEvery && this.gamesSinceCal >= this.autoRecalEvery;
    }

    /** Parties mises en place depuis la dernière calibration (gardé dans le navigateur : la mécanique ne se recale pas au rechargement) */
    setGamesSinceCal(n) {
        this.gamesSinceCal = n;
        try { localStorage.setItem('phantomGamesSinceCal', String(n)); } catch (e) { }
    }

    async snapToCenter() {
        this.lastError = null;
        return await this.sendCommand(this.OP_CODES.SNAPTOCENTERCOM);
    }

    /**
     * Recale la mécanique quand le chariot vise à côté des cases.
     * Pendant une partie l'échiquier ne tient pas compte de CALIBRATION seule :
     * on abandonne les coups en attente, on termine la partie, on calibre,
     * puis on repose la position (GAME_START complet). Les positions reçues
     * entre-temps (partie suivie) sont gardées : seule la dernière est rejouée.
     * @param {() => string|null} getFen position à reposer ensuite (null : rien)
     */
    async recalibrate(getFen = () => null) {
        if (!this.isConnected || this.recalibrating) return false;
        this.recalibrating = true;
        this.pendingFen = null;
        this.movesSinceCal = 0;
        this.setGamesSinceCal(0);
        this.lastError = null;
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        window.dispatchEvent(new CustomEvent('phantomMoveStart'));   // le minuteur de vote attend
        this.showBlockingOverlay?.(window.tt?.('ui.phantom.calibrating') || 'Calibration du Phantom...', 0);
        try {
            // Abandonner le mouvement en cours et la file
            this.moveQueue = [];
            if (this.moveTimeout) { clearTimeout(this.moveTimeout); this.moveTimeout = null; }
            const pending = this.moveDoneResolver;
            this.moveDoneResolver = null;
            pending?.();

            this.log('🛠️ Recalibration : fin de partie, calibration, remise en place', 'info');
            await this.sendGameEnd();
            await sleep(1500);
            // Fin de calibration : retour de l'échiquier (CALIBRATION ou MOVE_DONE), sinon 20 s
            const finished = new Promise(resolve => {
                this.calibrationResolver = resolve;
                setTimeout(resolve, 20000);
            });
            await this.calibrate();
            await finished;
            this.calibrationResolver = null;
            await sleep(1000);
        } finally {
            this.recalibrating = false;
            this.isMoving = false;
        }
        const fen = this.pendingFen || getFen();
        this.pendingFen = null;
        this.lastFenSent = null;   // forcer un GAME_START complet
        if (fen) {
            this.queuePosition(fen);
        } else {
            this.hideBlockingOverlay?.();
            window.dispatchEvent(new CustomEvent('phantomMoveComplete'));
        }
        return true;
    }

    // ========== MÉTHODE PRINCIPALE DE SYNC ==========

    /**
     * 🎯 Méthode appelée par l'extérieur pour synchroniser une position
     * Ajoute à la file d'attente au lieu d'exécuter directement
     */
    async syncPosition(fen) {
        if (!this.enabled || !this.isConnected) {
            console.log('⚠️ Phantom non actif');
            return false;
        }

        this.queuePosition(fen);
        return true;
    }

    // ========== PARAMÈTRES ==========

    async setSpeed(speed) {
        if (!this.characteristics.speed) {
            this.log('⚠️ Vitesse indisponible', 'warn');
            return false;
        }

        try {
            const value = Math.max(1, Math.min(5, speed));
            const encoded = new TextEncoder().encode(value.toString());
            await this.characteristics.speed.writeValue(encoded);
            this.currentSpeed = value;
            this.log(`⚡ Vitesse: ${value}/5`, 'info');
            refreshPhantomSpeedControls();
            return true;
        } catch (error) {
            this.log(`❌ Erreur vitesse: ${error.message}`, 'error');
            return false;
        }
    }

    async setVolume(volume) {
        if (!this.characteristics.sound) {
            this.log('⚠️ Volume indisponible', 'warn');
            return false;
        }

        try {
            const value = Math.max(0, Math.min(100, volume));
            const soundSettings = `${value},1`;
            const encoded = new TextEncoder().encode(soundSettings);
            await this.characteristics.sound.writeValue(encoded);
            this.log(`🔊 Volume: ${value}%`, 'info');
            return true;
        } catch (error) {
            this.log(`❌ Erreur volume: ${error.message}`, 'error');
            return false;
        }
    }

    // ========== UTILITAIRES ==========

    log(message, type = 'info') {
        const prefix = '🎯 [Phantom]';
        const fullMessage = `${prefix} ${message}`;

        switch (type) {
            case 'error':
                console.error(fullMessage);
                break;
            case 'warn':
                console.warn(fullMessage);
                break;
            case 'success':
                console.log(`%c${fullMessage}`, 'color: #4CAF50');
                break;
            case 'sent':
                console.log(`%c${fullMessage}`, 'color: #2196F3');
                break;
            case 'received':
                console.log(`%c${fullMessage}`, 'color: #FF9800');
                break;
            default:
                console.log(fullMessage);
        }

        // Mettre à jour le log UI si présent
        const logElement = document.getElementById('phantom-log');
        if (logElement) {
            const entry = document.createElement('div');
            entry.className = `log-entry log-${type}`;
            entry.textContent = `${new Date().toLocaleTimeString()} - ${message}`;
            logElement.appendChild(entry);
            logElement.scrollTop = logElement.scrollHeight;
        }
    }

    // ========== PERSISTANCE ==========

    /**
     * 🆕 Sauvegarde l'état en localStorage
     */
    saveState() {
        try {
            const state = {
                wasConnected: true,
                deviceName: this.device?.name || 'Phantom',
                timestamp: Date.now()
            };
            localStorage.setItem('phantomState', JSON.stringify(state));
            this.log('💾 État sauvegardé', 'info');
        } catch (e) {
            console.warn('Impossible de sauvegarder l\'état Phantom:', e);
        }
    }

    /**
     * 🆕 Efface l'état sauvegardé
     */
    clearState() {
        try {
            localStorage.removeItem('phantomState');
            this.log('🗑️ État effacé', 'info');
        } catch (e) {
            console.warn('Impossible d\'effacer l\'état Phantom:', e);
        }
    }

    /**
     * 🆕 Vérifie si une reconnexion est suggérée
     */
    checkPreviousConnection() {
        try {
            const stateStr = localStorage.getItem('phantomState');
            if (!stateStr) return null;

            const state = JSON.parse(stateStr);

            // Vérifier que l'état n'est pas trop vieux (24h max)
            const maxAge = 24 * 60 * 60 * 1000;
            if (Date.now() - state.timestamp > maxAge) {
                this.clearState();
                return null;
            }

            return state;
        } catch (e) {
            return null;
        }
    }

    /**
     * 🆕 Affiche le prompt de reconnexion si nécessaire
     */
    showReconnectPrompt() {
        const previousState = this.checkPreviousConnection();
        if (!previousState) return;

        // Vérifier si le prompt existe déjà
        if (document.getElementById('phantom-reconnect-prompt')) return;

        const prompt = document.createElement('div');
        prompt.id = 'phantom-reconnect-prompt';
        prompt.innerHTML = `
            <div class="phantom-reconnect-content">
                <span class="phantom-reconnect-icon"><i class="fab fa-bluetooth-b"></i></span>
                <span class="phantom-reconnect-text">Reconnecter <b></b> ?</span>
                <button id="phantom-reconnect-yes">Connecter</button>
                <button id="phantom-reconnect-no" aria-label="Fermer">×</button>
            </div>
        `;
        prompt.querySelector('.phantom-reconnect-text b').textContent = previousState.deviceName || 'le Phantom';
        document.body.appendChild(prompt);

        // Styles (charte du site : carte sombre et liseré orange, comme les notifications)
        if (!document.getElementById('phantom-reconnect-styles')) {
            const style = document.createElement('style');
            style.id = 'phantom-reconnect-styles';
            style.textContent = `
                #phantom-reconnect-prompt {
                    position: fixed;
                    top: calc(var(--nav-height, 70px) + 12px);
                    right: 16px;
                    z-index: var(--z-toast, 10000);
                    animation: phantomReconnectIn 0.22s ease-out both;
                }

                @keyframes phantomReconnectIn {
                    from { opacity: 0; transform: translateY(-6px); }
                    to { opacity: 1; transform: none; }
                }

                .phantom-reconnect-content {
                    display: flex;
                    align-items: center;
                    gap: 12px;
                    max-width: calc(100vw - 32px);
                    padding: 10px 10px 10px 14px;
                    border-radius: var(--radius-md, 6px);
                    background: rgba(26, 21, 18, 0.97);
                    border: 1px solid rgba(255, 255, 255, 0.08);
                    border-left: 3px solid #ff8a3d;
                    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
                    color: var(--text-primary, #f5ede6);
                    font-size: 0.92rem;
                }

                .phantom-reconnect-icon {
                    flex: none;
                    width: 28px;
                    height: 28px;
                    display: grid;
                    place-items: center;
                    border-radius: var(--radius-sm, 4px);
                    background: rgba(255, 138, 61, 0.16);
                    color: #ff8a3d;
                }

                .phantom-reconnect-text { min-width: 0; }
                .phantom-reconnect-text b { font-weight: 600; }

                .phantom-reconnect-content button {
                    flex: none;
                    border: none;
                    cursor: pointer;
                    font: inherit;
                    transition: background 0.15s, color 0.15s;
                }

                #phantom-reconnect-yes {
                    padding: 6px 14px;
                    border-radius: var(--radius-sm, 4px);
                    background: #ff8a3d;
                    color: #1a1512;
                    font-weight: 600;
                }

                #phantom-reconnect-yes:hover { background: #ffa463; }

                #phantom-reconnect-no {
                    width: 24px;
                    height: 24px;
                    border-radius: var(--radius-sm, 4px);
                    background: none;
                    color: var(--text-muted, #7f736b);
                    font-size: 18px;
                    line-height: 1;
                }

                #phantom-reconnect-no:hover { color: var(--text-primary, #f5ede6); background: rgba(255, 255, 255, 0.06); }
            `;
            document.head.appendChild(style);
        }

        // Event listeners
        document.getElementById('phantom-reconnect-yes')?.addEventListener('click', async () => {
           prompt.remove();

           // 1. D'abord connecter au Phantom
           const success = await this.connect();

           // 2. SEULEMENT si la connexion réussit, afficher le panneau
           if (success) {
               const phantomCheckbox = document.getElementById('phantomChess');
               if (phantomCheckbox && !phantomCheckbox.checked) {
                   phantomCheckbox.checked = true;
                   $(phantomCheckbox).trigger('change');
               }
           }
        });

        document.getElementById('phantom-reconnect-no')?.addEventListener('click', () => {
            prompt.remove();
            this.clearState();
        });

        // Auto-dismiss après 10 secondes
        setTimeout(() => {
            if (document.getElementById('phantom-reconnect-prompt')) {
                prompt.remove();
            }
        }, 10000);
    }

    // ========== WEBCAM ==========

    /**
     * 🆕 Démarre la webcam et l'affiche en overlay sur l'échiquier
     */
    async startWebcam() {
        try {
            // Vérifier si déjà active
            if (this.webcamStream) {
                this.log('📷 Webcam déjà active', 'info');
                return true;
            }

            this.log('📷 Démarrage webcam...', 'info');

            // Demander l'accès à la webcam
            this.webcamStream = await navigator.mediaDevices.getUserMedia({
                video: {
                    width: { ideal: 640 },
                    height: { ideal: 480 },
                    facingMode: 'environment' // Caméra arrière si disponible
                },
                audio: false
            });

            // Créer l'overlay vidéo
            this.createWebcamOverlay();

            // Connecter le stream à la vidéo
            const video = document.getElementById('phantom-webcam-video');
            if (video) {
                video.srcObject = this.webcamStream;
                video.play();
            }

            this.log('📷 Webcam active', 'success');
            refreshPhantomWebcamControls();
            return true;

        } catch (error) {
            this.log(`📷 Erreur webcam: ${error.message}`, 'error');
            console.error('Erreur webcam:', error);
            return false;
        }
    }

    /**
     * 🆕 Arrête la webcam
     */
    stopWebcam() {
        if (this.webcamStream) {
            this.webcamStream.getTracks().forEach(track => track.stop());
            this.webcamStream = null;
            this.log('📷 Webcam arrêtée', 'info');
        }

        // Supprimer l'overlay
        const overlay = document.getElementById('phantom-webcam-overlay');
        if (overlay) {
            overlay.remove();
        }
        refreshPhantomWebcamControls();
    }

    /**
     * 🆕 Crée l'overlay vidéo sur l'échiquier
     */
    createWebcamOverlay() {
        // Supprimer si existe déjà
        const existing = document.getElementById('phantom-webcam-overlay');
        if (existing) existing.remove();

        // Trouver l'échiquier
        const boardContainer = document.getElementById('myBoard') ||
                               document.getElementById('board') ||
                               document.querySelector('.board-container') ||
                               document.querySelector('[class*="board"]');

        if (!boardContainer) {
            this.log('⚠️ Échiquier non trouvé pour overlay webcam', 'warn');
            return;
        }

        // S'assurer que le conteneur est positionné
        const computedStyle = window.getComputedStyle(boardContainer);
        if (computedStyle.position === 'static') {
            boardContainer.style.position = 'relative';
        }

        // Créer l'overlay
        const overlay = document.createElement('div');
        overlay.id = 'phantom-webcam-overlay';
        overlay.innerHTML = `
            <video id="phantom-webcam-video" autoplay playsinline muted></video>
            <div class="phantom-webcam-controls">
                <button id="phantom-webcam-toggle" title="Afficher/Masquer">👁️</button>
                <button id="phantom-webcam-opacity-down" title="Moins transparent">➖</button>
                <button id="phantom-webcam-opacity-up" title="Plus transparent">➕</button>
            </div>
        `;

        boardContainer.appendChild(overlay);

        // Ajouter les styles
        if (!document.getElementById('phantom-webcam-styles')) {
            const style = document.createElement('style');
            style.id = 'phantom-webcam-styles';
            style.textContent = `
                #phantom-webcam-overlay {
                    position: absolute;
                    top: 0;
                    left: 0;
                    width: 100%;
                    height: 100%;
                    pointer-events: none;
                    z-index: 50;
                }

                #phantom-webcam-overlay video {
                    width: 100%;
                    height: 100%;
                    object-fit: cover;
                    opacity: 0.5;
                    transition: opacity 0.3s ease;
                }

                #phantom-webcam-overlay.hidden video {
                    opacity: 0;
                }

                .phantom-webcam-controls {
                    position: absolute;
                    bottom: 10px;
                    right: 10px;
                    display: flex;
                    gap: 5px;
                    pointer-events: auto;
                }

                .phantom-webcam-controls button {
                    width: 32px;
                    height: 32px;
                    border: none;
                    border-radius: 6px;
                    background: rgba(0, 0, 0, 0.7);
                    color: white;
                    cursor: pointer;
                    font-size: 14px;
                    transition: background 0.2s;
                }

                .phantom-webcam-controls button:hover {
                    background: rgba(102, 126, 234, 0.8);
                }
            `;
            document.head.appendChild(style);
        }

        // Ajouter les event listeners
        this.setupWebcamControls();
    }

    /**
     * 🆕 Configure les contrôles de la webcam
     */
    setupWebcamControls() {
        const overlay = document.getElementById('phantom-webcam-overlay');
        const video = document.getElementById('phantom-webcam-video');

        if (!overlay || !video) return;

        // Opacité initiale
        this.webcamOpacity = 0.5;
        this.webcamVisible = true;

        // Toggle visibilité
        document.getElementById('phantom-webcam-toggle')?.addEventListener('click', () => {
            this.webcamVisible = !this.webcamVisible;
            video.style.opacity = this.webcamVisible ? this.webcamOpacity : 0;
        });

        // Diminuer opacité
        document.getElementById('phantom-webcam-opacity-down')?.addEventListener('click', () => {
            this.webcamOpacity = Math.max(0.1, this.webcamOpacity - 0.1);
            if (this.webcamVisible) {
                video.style.opacity = this.webcamOpacity;
            }
        });

        // Augmenter opacité
        document.getElementById('phantom-webcam-opacity-up')?.addEventListener('click', () => {
            this.webcamOpacity = Math.min(1, this.webcamOpacity + 0.1);
            if (this.webcamVisible) {
                video.style.opacity = this.webcamOpacity;
            }
        });
    }

    // ========== UI ==========

    updateUI(connected) {
        // Utiliser le paramètre ou l'état interne
        const isConn = (connected !== undefined) ? connected : this.isConnected;

        const statusEl = document.getElementById('phantom-status');
        if (statusEl) {
            if (isConn) {
                statusEl.textContent = `✅ Connecté: ${this.device ? this.device.name : 'Phantom'}`;
                statusEl.style.background = 'rgba(72, 187, 120, 0.3)';
            } else {
                statusEl.textContent = '❌ Déconnecté';
                statusEl.style.background = 'rgba(244, 67, 54, 0.3)';
            }
        }

        // Activer/désactiver les boutons (compatible jQuery et vanilla)
        const buttonIds = [
            'phantom-connect', 'phantom-disconnect', 'phantom-calibrate',
            'phantom-test', 'phantom-speed', 'phantom-volume', 'phantom-undo',
            'phantom-game-start', 'phantom-game-end'
        ];

        buttonIds.forEach(id => {
            const el = document.getElementById(id);
            if (el) {
                if (id === 'phantom-connect') {
                    el.disabled = isConn;
                } else {
                    el.disabled = !isConn;
                }
            }
        });
    }

    setEnabled(enabled) {
        this.enabled = enabled;
        this.log(enabled ? '🟢 Activé' : '🔴 Désactivé', 'info');

        if (!enabled) {
            this.moveQueue = [];
            this.isMoving = false;
        }
    }

    isEnabled() {
        return this.enabled && this.isConnected;
    }

    /**
     * 🆕 Retourne si un mouvement est en cours (pour bloquer l'UI externe)
     */
    isBusy() {
        return this.isMoving || this.moveQueue.length > 0;
    }
}

// Instance globale
window.phantomChessboard = new PhantomChessboard();

/**
 * 🎯 FONCTION GLOBALE appelée par chessVoterApp.js après chaque coup
 */
window.syncPhantomPosition = function() {
    if (!window.phantomChessboard) {
        console.log('⚠️ [syncPhantomPosition] phantomChessboard non disponible');
        return;
    }

    if (!window.phantomChessboard.isConnected) {
        console.log('⚠️ [syncPhantomPosition] Phantom non connecté');
        return;
    }

    if (!window.phantomChessboard.enabled) {
        console.log('⚠️ [syncPhantomPosition] Phantom désactivé');
        return;
    }

    if (typeof chess === 'undefined') {
        console.log('⚠️ [syncPhantomPosition] chess.js non disponible');
        return;
    }

    const currentFen = chess.fen();
    console.log('🔄 [syncPhantomPosition] Sync vers Phantom:', currentFen);

    window.phantomChessboard.syncPosition(currentFen);
};

/**
 * 🆕 Fonction pour vérifier si le Phantom est occupé (pour bloquer les votes etc.)
 */
window.isPhantomBusy = function() {
    return window.phantomChessboard &&
           window.phantomChessboard.isConnected &&
           window.phantomChessboard.enabled &&
           window.phantomChessboard.isBusy();
};

// 🆕 Au chargement, vérifier si on doit proposer une reconnexion
document.addEventListener('DOMContentLoaded', function() {
    // Petit délai pour laisser le temps à l'UI de se charger
    setTimeout(() => {
        if (window.phantomChessboard) {
            window.phantomChessboard.showReconnectPrompt();
        }
    }, 1500);
});

console.log('🎯 Phantom.js chargé - Version avec file d\'attente et blocage UI');

// ========== RÉGLAGES PHANTOM COMPACTS (menus Partie, Live, Tournoi) ==========
// Recalibration automatique [data-ph-autorecal] : réglage commun, gardé dans le navigateur
function refreshPhantomAutoRecalControls() {
    const every = String(window.phantomChessboard?.autoRecalEvery ?? 0);
    document.querySelectorAll('[data-ph-autorecal]').forEach(s => { s.value = every; });
}
document.addEventListener('change', (e) => {
    const sel = e.target.closest?.('[data-ph-autorecal]');
    const phantom = window.phantomChessboard;
    if (!sel || !phantom) return;
    phantom.autoRecalEvery = Number(sel.value) || 0;
    try { localStorage.setItem('phantomAutoRecalGames', String(phantom.autoRecalEvery)); } catch (err) { }
    phantom.log(phantom.autoRecalEvery
        ? `🛠️ Calibration avant une nouvelle partie toutes les ${phantom.autoRecalEvery} parties (${phantom.gamesSinceCal} depuis la dernière)`
        : '🛠️ Calibration automatique désactivée', 'info');
    refreshPhantomAutoRecalControls();
});
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refreshPhantomAutoRecalControls);
else refreshPhantomAutoRecalControls();

// Sélecteurs de vitesse 1..5 [data-ph-speed] : tous affichent la vitesse réelle du Phantom
function refreshPhantomSpeedControls() {
    const speed = window.phantomChessboard?.currentSpeed;
    document.querySelectorAll('[data-ph-speed] button').forEach(b => {
        b.classList.toggle('is-active', Number(b.dataset.speed) === speed);
    });
}
document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-ph-speed] button');
    if (!btn) return;
    const phantom = window.phantomChessboard;
    if (!phantom?.isConnected) return;
    await phantom.setSpeed(Number(btn.dataset.speed));
});

// Webcam en surimpression sur l'échiquier : option du menu Phantom, désactivée par défaut
const WEBCAM_KEY = 'phantomWebcam';
function phantomWebcamWanted() {
    try { return localStorage.getItem(WEBCAM_KEY) === '1'; } catch { return false; }
}
function refreshPhantomWebcamControls() {
    const on = !!window.phantomChessboard?.webcamStream;
    const label = (k, d) => { const s = window.i18n?.t(k); return s && s !== k ? s : d; };
    document.querySelectorAll('[data-ph-webcam]').forEach(b => {
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', String(on));
        const span = b.querySelector('span');
        if (span) {
            const key = on ? 'setup.webcamOn' : 'setup.webcamOff';
            span.dataset.i18n = key;
            span.textContent = label(key, on ? 'On' : 'Off');
        }
    });
}
document.addEventListener('click', async (e) => {
    if (!e.target.closest('[data-ph-webcam]')) return;
    const phantom = window.phantomChessboard;
    if (!phantom) return;
    if (phantom.webcamStream) {
        try { localStorage.setItem(WEBCAM_KEY, '0'); } catch {}
        phantom.stopWebcam();
    } else {
        try { localStorage.setItem(WEBCAM_KEY, '1'); } catch {}
        const ok = await phantom.startWebcam();
        if (!ok) { try { localStorage.setItem(WEBCAM_KEY, '0'); } catch {} }
    }
    refreshPhantomWebcamControls();
});
