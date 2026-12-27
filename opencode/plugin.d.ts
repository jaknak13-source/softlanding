/** @param {{ client: any }} input */
export declare const Softlanding: ({ client }: {
    client: any;
}) => Promise<{
    /** @param {{ event: any }} input */
    event: ({ event }: {
        event: any;
    }) => Promise<void>;
    /** @param {{ sessionID: string, message: { id: string } }} input */
    'chat.params': ({ sessionID, message }: {
        sessionID: string;
        message: {
            id: string;
        };
    }) => Promise<void>;
    /** @param {{ sessionID?: string }} input @param {{ system: string[] }} output */
    'experimental.chat.system.transform': ({ sessionID }: {
        sessionID?: string;
    }, output: {
        system: string[];
    }) => Promise<void>;
}>;
export default Softlanding;
