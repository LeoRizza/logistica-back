/**
 * Settlement Service
 * Servicio para cálculo y gestión de liquidaciones de choferes
 */

import { BaseService } from './baseService';
import {
  SettlementCalculationInput,
  SettlementData,
  TripSummary,
  SettlementDTO,
  CreateSettlementInput,
  UpdateSettlementInput,
} from '../types/settlement';
import { prisma } from '../config/database';
import type { Trip, TripExpense, Settlement } from '@prisma/client';

class SettlementService extends BaseService {
  /**
   * Calcula liquidación para un chofer en un rango de fechas
   * @param input SettlementCalculationInput
   * @returns SettlementData con todos los cálculos
   */
  async calculateSettlement(input: SettlementCalculationInput): Promise<SettlementData> {
    const { driver_id, start_date, end_date } = input;

    // Validar que el chofer existe
    const driver = await prisma.driver.findUnique({
      where: { id: driver_id },
    });

    if (!driver) {
      throw new Error(`Driver not found with id: ${driver_id}`);
    }

    // Obtener todos los viajes del chofer en el rango de fechas
    const startDateObj = new Date(start_date);
    const endDateObj = new Date(end_date);
    endDateObj.setHours(23, 59, 59, 999); // Incluir todo el último día

    const trips = await prisma.trip.findMany({
      where: {
        driver_id,
        scheduled_date: {
          gte: startDateObj,
          lte: endDateObj,
        },
        deleted_at: null,
      },
      include: {
        tripExpenses: {
          where: { deleted_at: null },
        },
      },
      orderBy: {
        scheduled_date: 'asc',
      },
    });

    // Mapear viajes a TripSummary
    const tripSummaries: TripSummary[] = trips.map((trip: Trip & { tripExpenses: TripExpense[] }) => {
      const estimatedCost = trip.estimated_cost ?? 0;
      const actualCost = trip.actual_cost ?? 0;
      const perDiemsDelivered = trip.per_diems_delivered ?? 0;
      const tripExpensesTotal = trip.tripExpenses?.reduce(
        (sum: number, expense: TripExpense) => sum + (expense.amount ?? 0),
        0
      ) ?? 0;
      const distanceKm = trip.distance_km ?? undefined;
      const referenceNumber = trip.reference_number ?? '';
      const scheduledDate = trip.scheduled_date?.toISOString().split('T')[0] ?? '';

      return {
        id: trip.id,
        date: scheduledDate,
        reference_number: referenceNumber,
        estimated_cost: estimatedCost,
        actual_cost: actualCost,
        tripExpenses_total: tripExpensesTotal,
        per_diems_delivered: perDiemsDelivered,
        distance_km: distanceKm,
        tripExpenses: (trip.tripExpenses || []).map((expense: TripExpense) => ({
          id: expense.id,
          description: expense.description ?? 'Gasto imprevisto',
          amount: expense.amount ?? 0,
        })),
      };
    });

    // Calcular totales
    // REGLA 3: El total ganado es la suma de actual_cost, no estimated_cost
    const total_amount_earned = trips.reduce(
      (sum: number, trip: Trip & { tripExpenses: TripExpense[] }) => sum + (trip.actual_cost ?? 0),
      0
    );
    const total_trip_expenses = trips.reduce(
      (sum: number, trip: Trip & { tripExpenses: TripExpense[] }) =>
        sum +
        (trip.tripExpenses?.reduce(
          (expenseSum: number, expense: TripExpense) => expenseSum + (expense.amount ?? 0),
          0
        ) ?? 0),
      0
    );
    const total_unforesee_expenses = total_trip_expenses;
    const total_per_diems_delivered = trips.reduce(
      (sum: number, trip: Trip & { tripExpenses: TripExpense[] }) => sum + (trip.per_diems_delivered ?? 0),
      0
    );

    // Total de descuentos (gastos de viaje + viáticos entregados)
    const total_deductions = total_trip_expenses + total_per_diems_delivered;

    // Total a pagar
    const total_to_pay = total_amount_earned - total_deductions;

    return {
      driver_id,
      driver_name: driver.full_name ?? '',
      start_date: start_date,
      end_date: end_date,
      trips: tripSummaries,
      total_amount_earned,
      total_per_diems_delivered,
      total_unforesee_expenses,
      total_to_pay,
      total_deductions,
      settlement_date: new Date().toISOString().split('T')[0],
    };
  }

  /**
   * Guarda una liquidación en la base de datos
   * @param input CreateSettlementInput
   * @param created_by_id ID del usuario que crea la liquidación
   * @returns SettlementDTO
   */
  async createSettlement(
    input: CreateSettlementInput,
    created_by_id: string
  ): Promise<SettlementDTO> {
    // Calcular el monto final
    const final_amount =
      input.total_to_pay - input.extra_discounts + input.bonifications;

    // Crear la liquidación
    const settlement = await prisma.settlement.create({
      data: {
        driver_id: input.driver_id,
        driver_name: input.driver_name,
        start_date: new Date(input.start_date),
        end_date: new Date(input.end_date),
        total_amount_earned: input.total_amount_earned,
        total_per_diems_delivered: input.total_per_diems_delivered,
        total_unforesee_expenses: input.total_unforesee_expenses,
        total_to_pay: input.total_to_pay,
        total_deductions: input.total_deductions,
        extra_discounts: input.extra_discounts,
        bonifications: input.bonifications,
        final_amount: final_amount,
        payment_method: input.payment_method || 'CASH',
        notes: input.notes,
        is_paid: false,
        created_by_id,
      },
    });

    return this.formatSettlementDTO(settlement);
  }

  /**
   * Obtiene una liquidación por ID
   * @param id ID de la liquidación
   * @returns SettlementDTO
   */
  async getSettlementById(id: string): Promise<SettlementDTO> {
    const settlement = await prisma.settlement.findUnique({
      where: { id },
    });

    if (!settlement) {
      throw new Error(`Settlement not found with id: ${id}`);
    }

    return this.formatSettlementDTO(settlement);
  }

  /**
   * Obtiene liquidaciones de un chofer
   * @param driver_id ID del chofer
   * @param limit Cantidad de registros a retornar
   * @param offset Desplazamiento
   * @returns Array de SettlementDTO
   */
  async getSettlementsByDriver(driver_id: string, limit = 10, offset = 0) {
    const [settlements, total] = await Promise.all([
      prisma.settlement.findMany({
        where: { driver_id, deleted_at: null },
        orderBy: { created_at: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.settlement.count({
        where: { driver_id, deleted_at: null },
      }),
    ]);

    return {
      data: settlements.map((s: Settlement) => this.formatSettlementDTO(s)),
      total,
      limit,
      offset,
    };
  }

  /**
   * Actualiza una liquidación
   * @param id ID de la liquidación
   * @param input UpdateSettlementInput
   * @returns SettlementDTO
   */
  async updateSettlement(id: string, input: UpdateSettlementInput): Promise<SettlementDTO> {
    // Obtener la liquidación actual
    const current = await prisma.settlement.findUnique({
      where: { id },
    });

    if (!current) {
      throw new Error(`Settlement not found with id: ${id}`);
    }

    // Recalcular final_amount si es necesario
    const extra_discounts = input.extra_discounts ?? current.extra_discounts;
    const bonifications = input.bonifications ?? current.bonifications;
    const final_amount = current.total_to_pay - extra_discounts + bonifications;

    // Actualizar
    const updated = await prisma.settlement.update({
      where: { id },
      data: {
        extra_discounts,
        bonifications,
        final_amount,
        payment_method: input.payment_method ?? current.payment_method,
        notes: input.notes ?? current.notes,
        is_paid: input.is_paid ?? current.is_paid,
        payment_date: input.payment_date ?? current.payment_date,
        updated_at: new Date(),
      },
    });

    return this.formatSettlementDTO(updated);
  }

  /**
   * Obtiene todas las liquidaciones
   * @param limit Cantidad de registros
   * @param offset Desplazamiento
   * @returns Array paginado de SettlementDTO
   */
  async getAllSettlements(limit = 10, offset = 0) {
    const [settlements, total] = await Promise.all([
      prisma.settlement.findMany({
        where: { deleted_at: null },
        orderBy: { created_at: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.settlement.count({
        where: { deleted_at: null },
      }),
    ]);

    return {
      data: settlements.map((s: Settlement) => this.formatSettlementDTO(s)),
      total,
      limit,
      offset,
    };
  }

  /**
   * Marca una liquidación como pagada
   * @param id ID de la liquidación
   * @returns SettlementDTO
   */
  async markAsPaid(id: string): Promise<SettlementDTO> {
    const settlement = await prisma.settlement.update({
      where: { id },
      data: {
        is_paid: true,
        payment_date: new Date(),
        updated_at: new Date(),
      },
    });

    return this.formatSettlementDTO(settlement);
  }

  /**
   * Elimina (soft delete) una liquidación
   * @param id ID de la liquidación
   */
  async deleteSettlement(id: string): Promise<void> {
    await prisma.settlement.update({
      where: { id },
      data: {
        deleted_at: new Date(),
        updated_at: new Date(),
      },
    });
  }

  /**
   * Formatea un settlement de prisma a SettlementDTO
   * @param settlement Settlement de Prisma
   * @returns SettlementDTO
   */
  private formatSettlementDTO(settlement: Settlement): SettlementDTO {
    const startDate = settlement.start_date
      ? settlement.start_date.toISOString().split('T')[0]
      : '';
    const endDate = settlement.end_date
      ? settlement.end_date.toISOString().split('T')[0]
      : '';

    return {
      id: settlement.id ?? '',
      driver_id: settlement.driver_id ?? '',
      driver_name: settlement.driver_name ?? '',
      start_date: startDate,
      end_date: endDate,
      trips: [],
      total_amount_earned: settlement.total_amount_earned ?? 0,
      total_per_diems_delivered: settlement.total_per_diems_delivered ?? 0,
      total_unforesee_expenses: settlement.total_unforesee_expenses ?? 0,
      total_to_pay: settlement.total_to_pay ?? 0,
      total_deductions: settlement.total_deductions ?? 0,
      extra_discounts: settlement.extra_discounts ?? 0,
      bonifications: settlement.bonifications ?? 0,
      final_amount: settlement.final_amount ?? 0,
      payment_method: settlement.payment_method as any,
      notes: settlement.notes ?? null,
      is_paid: settlement.is_paid ?? false,
      payment_date: settlement.payment_date ?? null,
      created_at: settlement.created_at ?? new Date(),
      updated_at: settlement.updated_at ?? new Date(),
      deleted_at: settlement.deleted_at ?? null,
    };
  }
}

export default new SettlementService();
