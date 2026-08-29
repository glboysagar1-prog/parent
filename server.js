const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const admin = require('firebase-admin');

// Initialize Firebase Admin
let serviceAccount;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    console.log("✅ Using Firebase credentials from Environment Variable");
  } else {
    serviceAccount = require("./service-account.json");
    console.log("✅ Using Firebase credentials from local file");
  }
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
} catch (e) {
  console.error("❌ Failed to initialize Firebase Admin:", e.message);
}

const app = express();
const server = http.createServer(app);

// Allow all connections and specifically handle older protocol versions
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    },
    allowEIO3: true, // Support for older Socket.IO clients (Android v2)
    maxHttpBufferSize: 5e6 // 5MB for screenshot transfers
});

// ============= IN-MEMORY STATE =============
let childState = {
    online: false,
    socketId: null,
    fcmToken: null,        // Store FCM token for wake-up
    lastSeen: null,
    location: { lat: 0, lng: 0, timestamp: null },
    battery: { level: -1, charging: false },
    appUsage: [],          // Array of { packageName, totalTimeMinutes, lastUsed }
    blockedApps: [         // Default block list
        "com.zhiliaoapp.musically",  // TikTok
        "com.snapchat.android",      // Snapchat
        "com.instagram.android"      // Instagram
    ],
    deviceInfo: {
        model: "Unknown",
        androidVersion: "Unknown"
    },
    locked: false
};

let parentSocket = null;
let childSocket = null;

// ============= REST API (for quick checks) =============
app.use(express.json());

app.get('/', (req, res) => {
    res.send('<h1>✅ ParentGuard Server is Running Live!</h1><p>The WebSocket connections are active and waiting for devices.</p>');
});

app.get('/api/status', (req, res) => {
    res.json({
        childOnline: childState.online,
        lastSeen: childState.lastSeen,
        location: childState.location,
        battery: childState.battery,
        locked: childState.locked
    });
});

app.get('/api/usage', (req, res) => {
    res.json({ appUsage: childState.appUsage });
});

app.get('/api/blocklist', (req, res) => {
    res.json({ blockedApps: childState.blockedApps });
});

// ============= SOCKET.IO CONNECTIONS =============
io.on('connection', (socket) => {
    console.log('-------------------------------------------');
    console.log(`New connection: ${socket.id}`);

    // ---- CHILD DEVICE REGISTRATION ----
    socket.on('register_child', (deviceId) => {
        console.log(`✅ CHILD DEVICE CONNECTED: ${deviceId}`);
        childSocket = socket;
        childState.online = true;
        childState.socketId = socket.id;
        childState.lastSeen = new Date().toISOString();

        // Send the current block list to the child immediately
        socket.emit('update_blocklist', { apps: childState.blockedApps });

        // Notify parent that child is online
        if (parentSocket) {
            parentSocket.emit('child_status', { online: true, lastSeen: childState.lastSeen });
        }
    });

    socket.on('register_fcm_token', (token) => {
        console.log(`🔑 FCM Token registered for child`);
        childState.fcmToken = token;
    });

    // ---- PARENT DEVICE REGISTRATION ----
    socket.on('register_parent', (parentId) => {
        console.log(`✅ PARENT DEVICE CONNECTED: ${parentId}`);
        parentSocket = socket;

        // Send the full child state to parent immediately
        socket.emit('full_state', {
            online: childState.online,
            lastSeen: childState.lastSeen,
            location: childState.location,
            battery: childState.battery,
            appUsage: childState.appUsage,
            blockedApps: childState.blockedApps,
            locked: childState.locked,
            deviceInfo: childState.deviceInfo
        });
    });

    // ---- DATA FROM CHILD ----
    socket.on('location_update', (data) => {
        // data = { lat, lng, accuracy, timestamp }
        childState.location = data;
        childState.lastSeen = new Date().toISOString();
        console.log(`📍 Location: ${data.lat}, ${data.lng}`);
        if (parentSocket) {
            parentSocket.emit('location_update', data);
        }
    });

    socket.on('battery_update', (data) => {
        // data = { level, charging }
        childState.battery = data;
        if (parentSocket) {
            parentSocket.emit('battery_update', data);
        }
    });

    socket.on('app_usage_update', (data) => {
        // data = { apps: [{ packageName, totalTimeMinutes, lastUsed }] }
        childState.appUsage = data.apps || [];
        console.log(`📊 App usage received: ${childState.appUsage.length} apps`);
        if (parentSocket) {
            parentSocket.emit('app_usage_update', { apps: childState.appUsage });
        }
    });

    socket.on('device_info', (data) => {
        // data = { model, androidVersion }
        childState.deviceInfo = data;
        if (parentSocket) {
            parentSocket.emit('device_info', data);
        }
    });

    socket.on('screenshot_data', (data) => {
        console.log(`📸 Screenshot received from child`);
        if (parentSocket) {
            parentSocket.emit('screenshot_data', data);
        }
    });

    socket.on('camera_data', (data) => {
        console.log(`📷 Camera photo received from child`);
        if (parentSocket) {
            parentSocket.emit('camera_data', data);
        }
    });

    socket.on('audio_data', (data) => {
        console.log(`🎤 Audio recording received from child`);
        if (parentSocket) {
            parentSocket.emit('audio_data', data);
        }
    });

    // ---- WEBRTC SIGNALING ----
    // Relay WebRTC connection data between Parent and Child

    socket.on('webrtc_offer', (data) => {
        console.log(`🌐 WebRTC Offer received from ${socket === parentSocket ? 'Parent' : 'Child'}`);
        const targetSocket = socket === parentSocket ? childSocket : parentSocket;
        if (targetSocket) targetSocket.emit('webrtc_offer', data);
    });

    socket.on('webrtc_answer', (data) => {
        console.log(`🌐 WebRTC Answer received from ${socket === parentSocket ? 'Parent' : 'Child'}`);
        const targetSocket = socket === parentSocket ? childSocket : parentSocket;
        if (targetSocket) targetSocket.emit('webrtc_answer', data);
    });

    socket.on('webrtc_ice_candidate', (data) => {
        console.log(`🧊 WebRTC ICE Candidate received`);
        const targetSocket = socket === parentSocket ? childSocket : parentSocket;
        if (targetSocket) targetSocket.emit('webrtc_ice_candidate', data);
    });

    // ---- COMMANDS FROM PARENT ----
    socket.on('parent_command', (data) => {
        // data = { type: "lock_device" | "unlock_device" | "request_location" | "update_blocklist", ... }
        const command = data.type;
        console.log(`🎮 Parent Command: ${command}`);

        // Try to wake up the child device via FCM first
        if (childState.fcmToken) {
            const message = {
                data: {
                    action: 'WAKE_UP',
                    command: command
                },
                token: childState.fcmToken,
                android: {
                    priority: 'high'
                }
            };

            admin.messaging().send(message)
                .then((response) => {
                    console.log('Successfully sent FCM wake-up:', response);
                })
                .catch((error) => {
                    console.log('Error sending FCM:', error);
                });
        }

        switch (command) {
            case 'lock_device':
                childState.locked = true;
                if (childSocket) {
                    childSocket.emit('remote_command', { type: 'lock_device' });
                }
                if (parentSocket) {
                    parentSocket.emit('lock_status', { locked: true });
                }
                break;

            case 'unlock_device':
                childState.locked = false;
                if (childSocket) {
                    childSocket.emit('remote_command', { type: 'unlock_device' });
                }
                if (parentSocket) {
                    parentSocket.emit('lock_status', { locked: false });
                }
                break;

            case 'request_location':
                if (childSocket) {
                    childSocket.emit('remote_command', { type: 'send_location' });
                }
                break;

            case 'update_blocklist':
                // data.apps = ["com.package.name", ...]
                if (data.apps) {
                    childState.blockedApps = data.apps;
                    if (childSocket) {
                        childSocket.emit('update_blocklist', { apps: data.apps });
                    }
                }
                break;

            case 'take_screenshot':
                if (childSocket) {
                    childSocket.emit('remote_command', { type: 'take_screenshot' });
                }
                break;
        }
    });

    // ---- DISCONNECT HANDLING ----
    socket.on('disconnect', () => {
        if (childSocket && socket.id === childSocket.id) {
            console.log('❌ Child device disconnected');
            childState.online = false;
            childState.lastSeen = new Date().toISOString();
            childSocket = null;
            if (parentSocket) {
                parentSocket.emit('child_status', { online: false, lastSeen: childState.lastSeen });
            }
        }
        if (parentSocket && socket.id === parentSocket.id) {
            console.log('❌ Parent device disconnected');
            parentSocket = null;
        }
    });
});

// ============= TERMINAL CONTROLS (for testing) =============
process.stdin.on('data', (data) => {
    const input = data.toString().trim().toLowerCase();
    if (input === 'l') {
        console.log('🔒 Sending LOCK command...');
        childState.locked = true;
        if (childSocket) childSocket.emit('remote_command', { type: 'lock_device' });
    } else if (input === 'u') {
        console.log('🔓 Sending UNLOCK command...');
        childState.locked = false;
        if (childSocket) childSocket.emit('remote_command', { type: 'unlock_device' });
    } else if (input === 's') {
        console.log('📊 Current State:');
        console.log(JSON.stringify(childState, null, 2));
    }
});

// ============= START SERVER =============
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
    console.log('==========================================');
    console.log('   ParentGuard Server v2.0 (Render Ready)');
    console.log(`   Address: http://0.0.0.0:${PORT}`);
    console.log('==========================================');
    console.log('Terminal Commands:');
    console.log('  L = Lock child device');
    console.log('  U = Unlock child device');
    console.log('  S = Show current state');
    console.log('==========================================');
});
