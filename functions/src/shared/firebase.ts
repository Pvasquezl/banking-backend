import {getAuth} from "firebase-admin/auth";
import {getApp, getApps, initializeApp} from "firebase-admin/app";
import {getFirestore} from "firebase-admin/firestore";
import {getMessaging} from "firebase-admin/messaging";

const app = getApps().length === 0 ? initializeApp() : getApp();

export const auth = getAuth(app);
export const firestore = getFirestore(app);
export const messaging = getMessaging(app);
