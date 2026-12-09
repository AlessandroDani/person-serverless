import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, DeleteCommand, PutCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { randomUUID } from "node:crypto";


const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});
const sns = new SNSClient({});

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const jsonResponse = (statusCode, body) => ({
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
});

export async function getUsers() {
    try {
        const users = [];
        let lastEvaluatedKey;
        do {
            const page = await docClient.send(new ScanCommand({
                TableName: process.env.TABLE_NAME,
                ExclusiveStartKey: lastEvaluatedKey,
            }));
            users.push(...(page.Items ?? []));
            lastEvaluatedKey = page.LastEvaluatedKey;
        } while (lastEvaluatedKey);

        return jsonResponse(200, {
            message: "Lista de usuarios desde DynamoDB",
            technology: "NodeJs",
            method: "GET",
            data: users,
        });
    } catch (error) {
        console.error("Error al leer usuarios de DynamoDB", error);
        return jsonResponse(500, { error: "No se pudieron consultar los usuarios" });
    }
}

export async function postUsers(event) {
    let body;
    try {
        body = JSON.parse(event.body || "{}");
    } catch {
        return jsonResponse(400, { message: "El body debe ser un JSON válido" });
    }

    const { name, email } = body;
    if (typeof name !== "string" || !name.trim() || typeof email !== "string" || !EMAIL_PATTERN.test(email)) {
        return jsonResponse(400, { message: "name y email son requeridos, y email debe tener un formato válido" });
    }

    const newUser = {
        id: randomUUID(),
        name: name.trim(),
        email: email.trim(),
        createdAt: new Date().toISOString(),
    };

    try {
        await docClient.send(new PutCommand({
            TableName: process.env.TABLE_NAME,
            Item: newUser,
            ConditionExpression: "attribute_not_exists(id)",
        }));
    } catch (error) {
        console.error("Error al guardar el usuario en DynamoDB", error);
        return jsonResponse(500, { error: "No se pudo registrar el usuario" });
    }

    try {
        await sqs.send(new SendMessageCommand({
            QueueUrl: process.env.SQS_URL,
            MessageBody: JSON.stringify(newUser),
        }));
    } catch (error) {
        console.error(`No se pudo encolar el correo del usuario ${newUser.id}; se revierte el registro`, error);
        try {
            await docClient.send(new DeleteCommand({ TableName: process.env.TABLE_NAME, Key: { id: newUser.id } }));
        } catch (rollbackError) {
            console.error(`No se pudo revertir el registro del usuario ${newUser.id}`, rollbackError);
        }
        return jsonResponse(500, { error: "No se pudo registrar el usuario" });
    }

    return jsonResponse(201, {
        message: "Usuario creado y encolado exitosamente",
        technology: "NodeJs",
        method: "POST",
        user: newUser,
    });
}

export async function sendEmailWorker(event) {
    const batchItemFailures = [];

    for (const record of event.Records) {
        try {
            const user = JSON.parse(record.body);
            console.log(`Enviando correo de bienvenida del usuario ${user.id}`);

            await sns.send(new PublishCommand({
                TopicArn: process.env.SNS_TOPIC_ARN,
                Subject: "Registro exitoso",
                Message: `Bienvenido ${user.name}, tu cuenta ha sido creada exitosamente.`,
            }));
        } catch (error) {
            console.error(`No se pudo procesar el mensaje ${record.messageId}`, error);
            batchItemFailures.push({ itemIdentifier: record.messageId });
        }
    }

    return { batchItemFailures };
}
