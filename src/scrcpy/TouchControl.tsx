import {
    AndroidMotionEventAction,
    AndroidMotionEventButton,
    ScrcpyPointerId,
} from "@yume-chan/scrcpy";
import { type MouseEvent, type PointerEvent, useCallback, useEffect, useRef } from "react";
import { AdbScrcpyClient, AdbScrcpyOptions3_3_3 } from "@yume-chan/adb-scrcpy";
import * as React from "react";

const MOUSE_EVENT_BUTTON_TO_ANDROID_BUTTON = [
    AndroidMotionEventButton.Primary,
    AndroidMotionEventButton.Tertiary,
    AndroidMotionEventButton.Secondary,
    AndroidMotionEventButton.Back,
    AndroidMotionEventButton.Forward,
];

interface TouchControlProps {
    client: AdbScrcpyClient<AdbScrcpyOptions3_3_3<boolean>> | null;
    screenWidth: number;
    screenHeight: number;
    rotation?: number; // 屏幕旋转角度（度数）：0, 90, 180, 270
    children?: React.ReactNode;
    onTouchEvent?: (event: any) => void; // Callback for recording touch events
}

export function TouchControl({ client, screenWidth, screenHeight, rotation = 0, children, onTouchEvent }: TouchControlProps) {
    const containerRef = useRef<HTMLDivElement>(null);
    const activePointersRef = useRef<Set<number>>(new Set());

    /**
     * 客户端坐标转设备坐标（支持旋转）
     */
    const clientPositionToDevicePosition = useCallback((clientX: number, clientY: number) => {
        if (!containerRef.current) return { x: 0, y: 0 };

        const viewRect = containerRef.current.getBoundingClientRect();
        if (viewRect.width <= 0 || viewRect.height <= 0) {
            return { x: 0, y: 0 };
        }

        // 归一化坐标（0-1）
        const normalizedX = Math.max(0, Math.min(1, (clientX - viewRect.x) / viewRect.width));
        const normalizedY = Math.max(0, Math.min(1, (clientY - viewRect.y) / viewRect.height));

        let deviceX: number, deviceY: number;

        switch (rotation) {
            case 90:
                deviceX = screenWidth * normalizedY;
                deviceY = screenHeight * (1 - normalizedX);
                break;
            case 180:
                deviceX = screenWidth * (1 - normalizedX);
                deviceY = screenHeight * (1 - normalizedY);
                break;
            case 270:
                deviceX = screenWidth * (1 - normalizedY);
                deviceY = screenHeight * normalizedX;
                break;
            default:
                deviceX = screenWidth * normalizedX;
                deviceY = screenHeight * normalizedY;
        }

        return { x: deviceX, y: deviceY };
    }, [screenWidth, screenHeight, rotation]);

    // 注入触摸事件
    const injectTouch = (action: AndroidMotionEventAction, e: PointerEvent<HTMLDivElement>) => {
        if (!client?.controller || screenWidth <= 0 || screenHeight <= 0) return;

        const { pointerType } = e;
        const pointerId: bigint = pointerType === "mouse"
            ? ScrcpyPointerId.Finger
            : BigInt(e.pointerId);

        const { x, y } = clientPositionToDevicePosition(e.clientX, e.clientY);

        const touchMsg = {
            action,
            pointerId,
            videoWidth: screenWidth,
            videoHeight: screenHeight,
            pointerX: x,
            pointerY: y,
            pressure: action === AndroidMotionEventAction.Up ? 0 : (e.pressure || 1),
            actionButton: MOUSE_EVENT_BUTTON_TO_ANDROID_BUTTON[e.button] ?? AndroidMotionEventButton.None,
            buttons: action === AndroidMotionEventAction.Up ? 0 : e.buttons,
        };

        void client.controller.injectTouch(touchMsg);
        onTouchEvent?.(touchMsg);
    };

    const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
        if (!client?.controller) return;

        e.preventDefault();
        e.stopPropagation();

        activePointersRef.current.add(e.pointerId);
        try {
            e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
            // Ignore capture errors on synthetic events
        }
        injectTouch(AndroidMotionEventAction.Down, e);
    };

    const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
        if (!client?.controller) return;

        // Avoid flooding WebSocket with idle mouse hover moves when no button is pressed
        if (!activePointersRef.current.has(e.pointerId) && e.buttons === 0) {
            return;
        }

        e.preventDefault();
        e.stopPropagation();
        injectTouch(AndroidMotionEventAction.Move, e);
    };

    const releasePointer = (e: PointerEvent<HTMLDivElement>) => {
        if (!activePointersRef.current.has(e.pointerId)) {
            return;
        }
        activePointersRef.current.delete(e.pointerId);
        try {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
            }
        } catch {
            // Ignore release errors
        }

        e.preventDefault();
        e.stopPropagation();
        injectTouch(AndroidMotionEventAction.Up, e);
    };

    const handlePointerLeave = (e: PointerEvent<HTMLDivElement>) => {
        // Only release if this pointer was actually pressed down (prevents phantom Up events on hover exit)
        if (!activePointersRef.current.has(e.pointerId)) {
            return;
        }
        releasePointer(e);
    };

    const handleContextMenu = (e: MouseEvent<HTMLDivElement>) => {
        e.preventDefault();
    };

    useEffect(() => {
        const activePointers = activePointersRef.current;
        return () => {
            activePointers.clear();
        };
    }, [client]);

    // 使用原生事件监听器处理 wheel，设置 passive: false
    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        const handleWheel = (e: WheelEvent) => {
            if (!client?.controller || screenWidth <= 0 || screenHeight <= 0) return;

            e.preventDefault();
            e.stopPropagation();

            const { x, y } = clientPositionToDevicePosition(e.clientX, e.clientY);

            void client.controller.injectScroll({
                videoWidth: screenWidth,
                videoHeight: screenHeight,
                pointerX: x,
                pointerY: y,
                scrollX: -e.deltaX / 100,
                scrollY: -e.deltaY / 100,
                buttons: 0,
            });
        };

        container.addEventListener('wheel', handleWheel, { passive: false });

        return () => {
            container.removeEventListener('wheel', handleWheel);
        };
    }, [client, screenWidth, screenHeight, rotation, clientPositionToDevicePosition]);

    return (
        <div
            ref={containerRef}
            style={{
                transformOrigin: "center center",
                touchAction: "none",
                userSelect: "none",
                position: "relative",
                width: "100%",
                height: "100%",
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={releasePointer}
            onPointerCancel={releasePointer}
            onPointerLeave={handlePointerLeave}
            onContextMenu={handleContextMenu}
        >
            {children}
        </div>
    );
}
